import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

const secret = "sample-secret-not-a-real-credential";
let tempDir, db, adapter;
const oldDataDir = process.env.DATA_DIR;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-usage-privacy-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
  await db.updateSettings({ enableObservability: true, observabilityBatchSize: 1 });
  adapter = await (await import("@/lib/db/driver.js")).getAdapter();
});

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
  if (oldDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = oldDataDir;
});

describe("usage metadata privacy and unknown cost", () => {
  it("retains unknown and estimated metadata without storing the API key or query", async () => {
    await db.saveRequestUsage({ provider: "codex", model: "unpublished-model", apiKey: secret, endpoint: `/v1/chat?token=${secret}`,
      tokens: { prompt_tokens: 100, completion_tokens: 20, estimated: true }, latency: { total: 71 }, retries: 2 });
    const history = await db.getUsageHistory({ model: "unpublished-model" });
    expect(history[0]).toMatchObject({ cost: null, endpoint: "/v1/chat", meta: { tokenBasis: "estimated", costBasis: "api_equivalent", latency: { total: 71 }, retries: 2 } });
    const persisted = adapter.get("SELECT * FROM usageHistory WHERE model = ?", ["unpublished-model"]);
    const daily = adapter.get("SELECT data FROM usageDaily ORDER BY dateKey DESC LIMIT 1");
    expect(JSON.stringify([persisted, daily])).not.toContain(secret);
    for (const period of ["24h", "7d"]) {
      const stats = await db.getUsageStats(period);
      expect(stats.totalUnknownCostRequests).toBe(1);
      expect(stats.totalEstimatedTokenRequests).toBe(1);
      expect(stats.byModel["unpublished-model (codex)"].unknownCostRequests).toBe(1);
      expect(JSON.stringify(stats)).not.toContain(secret);
    }
  });

  it("counts new extra dispatches rather than summing old retry ordinals", async () => {
    for (const [retryCount, retriedRequest, retries] of [[0, false, 0], [1, true, 1], [2, false, 12]]) {
      await db.saveRequestUsage({
        provider: "codex", model: "gpt-6.2-sol", tokens: { prompt_tokens: 10, completion_tokens: 5 },
        attemptId: crypto.randomUUID(), retryCount, retriedRequest, retries,
      });
    }
    for (const period of ["24h", "7d"]) {
      const stats = await db.getUsageStats(period);
      expect(stats.extraAttempts).toBe(3);
      expect(stats.retriedRequests).toBe(1);
      expect(stats.retryMeasuredRecords).toBe(3);
    }
  });

  it("persists only bounded details and protects historical records on read", async () => {
    const detail = { id: "privacy-test", provider: "codex", model: "gpt-6.2-sol", status: "success", latency: { total: 5 }, tokens: { prompt_tokens: 9 },
      request: { headers: { Authorization: secret }, messages: [{ content: secret }] }, providerRequest: { api_key: secret },
      providerResponse: { text: secret }, response: { content: secret }, pxpipe: { detail: secret, applied: false } };
    await db.saveRequestDetail(detail);
    await vi.waitFor(() => expect(adapter.get("SELECT data FROM requestDetails WHERE id = ?", [detail.id])).toBeTruthy());
    const row = adapter.get("SELECT data FROM requestDetails WHERE id = ?", [detail.id]);
    expect(row.data).not.toContain(secret);
    expect(await db.getRequestDetailById(detail.id)).toMatchObject({ latency: { total: 5 }, tokens: { prompt_tokens: 9 }, request: { redacted: true } });
    adapter.run("INSERT INTO requestDetails(id, timestamp, provider, model, status, data) VALUES (?, ?, ?, ?, ?, ?)", ["legacy-private", new Date().toISOString(), "codex", "test", "success", JSON.stringify({ ...detail, id: "legacy-private" })]);
    expect(JSON.stringify(await db.getRequestDetailById("legacy-private"))).not.toContain(secret);
  });

  it("writes metadata-only diagnostic sessions with age and count limits", () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "9router-diagnostics-"));
    const logs = path.join(cwd, "logs");
    fs.mkdirSync(logs);
    fs.mkdirSync(path.join(logs, "request-1000000000000-old"));
    for (let i = 0; i < 200; i++) fs.mkdirSync(path.join(logs, `request-${Date.now() - i}-test${i}`));
    fs.mkdirSync(path.join(logs, "unrelated"));
    const moduleUrl = new URL("../../open-sse/utils/requestLogger.js", import.meta.url).href;
    const script = `const {createRequestLogger}=await import(${JSON.stringify(moduleUrl)}); const l=await createRequestLogger(); l.logTargetRequest("https://example.invalid/?key=${secret}", {Authorization:"${secret}"}, {message:"${secret}"}); l.logProviderResponse(500,"${secret}",{cookie:"${secret}"},{text:"${secret}"}); l.appendProviderChunk("${secret}"); l.logError(new Error("${secret}"));`;
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd, env: { ...process.env, ENABLE_REQUEST_LOGS: "true" }, encoding: "utf8" });
    expect(run.status).toBe(0);
    const entries = fs.readdirSync(logs);
    expect(entries.filter((name) => name.startsWith("request-")).length).toBeLessThanOrEqual(200);
    expect(entries).toContain("unrelated");
    expect(entries).not.toContain("request-1000000000000-old");
    for (const name of entries.filter((entry) => entry.startsWith("request-"))) {
      for (const file of fs.readdirSync(path.join(logs, name))) expect(fs.readFileSync(path.join(logs, name, file), "utf8")).not.toContain(secret);
    }
    fs.rmSync(cwd, { recursive: true, force: true });
  });
});
