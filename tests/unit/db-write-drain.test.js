import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getAdapter: vi.fn(), getSettings: vi.fn(), getPricingForModel: vi.fn(),
}));
vi.mock("@/lib/db/driver.js", () => ({ getAdapter: mocks.getAdapter }));
vi.mock("@/lib/db/repos/settingsRepo.js", () => ({ getSettings: mocks.getSettings }));
vi.mock("@/lib/db/repos/pricingRepo.js", () => ({ getPricingForModel: mocks.getPricingForModel }));

import { flushRequestDetails, saveRequestDetail } from "../../src/lib/db/repos/requestDetailsRepo.js";
import { flushUsageWrites, saveRequestUsage } from "../../src/lib/db/repos/usageRepo.js";

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

const adapter = { run: vi.fn(), get: vi.fn(), transaction: vi.fn(fn => fn()) };
const detail = id => ({ id, provider: "codex", model: "gpt-6.2-sol", status: "success" });
const saved = (table, id) => adapter.run.mock.calls.some(([sql, params]) =>
  sql.includes("INSERT INTO " + table) && (!id || params?.includes(id)));

describe("shutdown drains in-flight writes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("ENABLE_REQUEST_LOGS", "true");
    mocks.getAdapter.mockResolvedValue(adapter);
    mocks.getSettings.mockResolvedValue({ enableObservability: true, observabilityBatchSize: 1 });
    mocks.getPricingForModel.mockResolvedValue({ input: 1, output: 2 });
  });
  afterEach(async () => {
    await Promise.all([flushRequestDetails(), flushUsageWrites()]);
    vi.unstubAllEnvs();
  });

  it("waits for admission and the resulting detail write even before the buffer is populated", async () => {
    const settings = deferred();
    const database = deferred();
    mocks.getSettings.mockReturnValueOnce(settings.promise);
    mocks.getAdapter.mockReturnValueOnce(database.promise);
    const save = saveRequestDetail(detail("admission"));
    let drained = false;
    const drain = flushRequestDetails().then(() => { drained = true; });
    await Promise.resolve();
    expect(drained).toBe(false);
    settings.resolve({ enableObservability: true, observabilityBatchSize: 1 });
    await save;
    expect(mocks.getAdapter).toHaveBeenCalled();
    expect(drained).toBe(false);
    expect(saved("requestDetails", "admission")).toBe(false);
    database.resolve(adapter);
    await drain;
    expect(saved("requestDetails", "admission")).toBe(true);
  });

  it("joins a flush already writing a spliced-out batch, including a later buffered row", async () => {
    const database = deferred();
    mocks.getAdapter.mockReturnValueOnce(database.promise);
    await saveRequestDetail(detail("first"));
    let drained = false;
    const drain = flushRequestDetails().then(() => { drained = true; });
    await saveRequestDetail(detail("second"));
    expect(drained).toBe(false);
    expect(saved("requestDetails", "first")).toBe(false);
    database.resolve(adapter);
    await drain;
    expect(saved("requestDetails", "first")).toBe(true);
    expect(saved("requestDetails", "second")).toBe(true);
  });

  it("waits for cost resolution and usage persistence without dispatching any new request", async () => {
    const pricing = deferred();
    mocks.getPricingForModel.mockReturnValueOnce(pricing.promise);
    const save = saveRequestUsage({
      provider: "codex", model: "gpt-6.2-sol", attemptId: "write-drain-test",
      tokens: { prompt_tokens: 10, completion_tokens: 5 }, status: "ok",
    });
    let drained = false;
    const drain = flushUsageWrites().then(() => { drained = true; });
    await vi.waitFor(() => expect(mocks.getPricingForModel).toHaveBeenCalled());
    expect(drained).toBe(false);
    expect(saved("usageHistory")).toBe(false);
    pricing.resolve({ input: 1, output: 2 });
    await Promise.all([save, drain]);
    expect(saved("usageHistory")).toBe(true);
    expect(saved("usageDaily")).toBe(true);
  });
});
