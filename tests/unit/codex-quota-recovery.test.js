import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), refresh: vi.fn(), read: vi.fn(), write: vi.fn(), all: vi.fn() }));
vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: mocks.fetch }));
vi.mock("@/sse/services/tokenRefresh.js", () => ({ checkAndRefreshToken: mocks.refresh }));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: async () => ({}), pickProxyPoolId: () => null }));
vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.all, getProviderConnectionById: mocks.read,
  updateProviderConnection: mocks.write,
  getSettings: async () => ({}), getProxyPools: async () => [], validateApiKey: () => false,
}));

import { clearAccountError, getProviderCredentials, markAccountUnavailable } from "../../src/sse/services/auth.js";
import { getCodexQuotaAvailability } from "../../open-sse/services/usage/codex.js";
import { drainCodexQuotaProbes, recheckCodexQuota, recheckCodexQuotaCandidates } from "../../src/sse/services/codexQuota.js";
import { CodexExecutor } from "../../open-sse/executors/codex.js";
import { parseUpstreamError } from "../../open-sse/utils/error.js";

const ordinary = { allowed: true, limit_reached: false, primary_window: { used_percent: 12 }, secondary_window: null };
const model = "gpt-6.2-sol";
const lock = `modelLock_${model}`;
const proof = `codexQuotaLock:${lock}`;
const reviewModel = "gpt-5.6-luna-review";

describe("Codex quota recovery", () => {
  let connection;
  let accountId;
  const useQuota = () => markAccountUnavailable(connection.id, 429, "quota", "codex", model, Date.now() + 3_600_000, { accountId });
  const advance = () => new Promise(resolve => setTimeout(resolve, 3));
  beforeEach(() => {
    vi.resetAllMocks();
    accountId = crypto.randomUUID();
    connection = {
      id: "connection", provider: "codex", isActive: true, authType: "oauth",
      accessToken: "fake", refreshToken: "fake-refresh", providerSpecificData: { chatgptAccountId: accountId },
    };
    mocks.all.mockImplementation(async ({ provider, isActive }) =>
      provider === "codex" && (isActive === undefined || connection.isActive) ? [{ ...connection }] : []);
    mocks.read.mockImplementation(async () => ({ ...connection }));
    mocks.write.mockImplementation(async (_id, build) => {
      const patch = typeof build === "function" ? build(connection) : build;
      if (!patch) return null;
      connection = { ...connection, ...patch };
      return connection;
    });
    mocks.refresh.mockImplementation(async (_provider, credentials) => credentials);
    mocks.fetch.mockImplementation(async () => Response.json({ account_id: accountId, rate_limit: ordinary }));
  });

  it("trusts the typed quota error and preserves a reset farther away than 30 minutes", async () => {
    const resetsAt = Math.ceil((Date.now() + 3_600_000) / 1000);
    const parse = type => parseUpstreamError(Response.json({ error: { type, resets_at: resetsAt } }, {
      status: 429,
    }), new CodexExecutor());
    expect(await parse("rate_limit_exceeded")).not.toHaveProperty("codexQuota");
    const parsed = await parse("usage_limit_reached");
    expect(parsed.resetsAtMs).toBe(resetsAt * 1000);
    await markAccountUnavailable(connection.id, 429, "quota", "codex", model, parsed.resetsAtMs, { ...parsed.codexQuota, accountId });
    expect(Date.parse(connection[lock])).toBe(resetsAt * 1000);
    expect(connection[proof]).toMatchObject({ pool: "normal", accountId });
  });

  it("restores normal routing, coalescing a parallel probe while other routes can select", async () => {
    await useQuota();
    connection.backoffLevel = 4;
    connection.modelLock_expired = new Date(Date.now() - 1000).toISOString();
    await advance();
    let finish;
    let started;
    const reading = new Promise(resolve => { started = resolve; });
    mocks.fetch.mockImplementationOnce(() => { started(); return new Promise(resolve => { finish = resolve; }); });
    const first = getProviderCredentials("codex", null, model);
    await reading;
    const second = getProviderCredentials("codex", null, model);
    expect(await getProviderCredentials("codex", null, "gpt-6.1-terra")).toMatchObject({ connectionId: connection.id });
    finish(Response.json({ account_id: accountId, rate_limit: ordinary }));
    expect(await first).toMatchObject({ connectionId: connection.id });
    expect(await second).toMatchObject({ connectionId: connection.id });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(connection[lock]).toBeNull();
    expect(connection).toMatchObject({ testStatus: "active", lastError: null, errorCode: null, lastErrorAt: null, backoffLevel: 0 });
  });

  it("clears stale health fields after successful routing but retains a newer lock", async () => {
    await useQuota();
    connection.backoffLevel = 4;
    const snapshot = { ...connection };
    await advance();
    await markAccountUnavailable(connection.id, 401, "authentication", "codex", model);
    await clearAccountError(connection.id, snapshot, model);
    expect(connection).toMatchObject({ testStatus: "unavailable", errorCode: 401, lastError: "authentication" });
    expect(connection[lock]).toBeTruthy();
    // A later successful request with the current expired lock can clear it.
    connection[lock] = new Date(Date.now() - 1000).toISOString();
    await clearAccountError(connection.id, { ...connection }, model);
    expect(connection[lock]).toBeNull();
    expect(connection).toMatchObject({ testStatus: "active", lastError: null, errorCode: null, lastErrorAt: null, backoffLevel: 0 });
  });

  it("preserves unproved and mismatched quota pools and rate-limits unavailable probes", async () => {
    await useQuota();
    await markAccountUnavailable(connection.id, 429, "quota", "codex", reviewModel, Date.now() + 3_600_000, { accountId });
    connection["modelLock_another-model"] = connection[lock];
    await advance();
    mocks.fetch.mockImplementation(async () => Response.json({
      account_id: accountId, rate_limit: { ...ordinary, limit_reached: true }, code_review_rate_limit: ordinary,
    }));
    expect(await getProviderCredentials("codex", null, model)).toMatchObject({ allRateLimited: true });
    expect(await getProviderCredentials("codex", null, model)).toMatchObject({ allRateLimited: true });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(connection[lock]).toBeTruthy();
    expect(connection[`modelLock_${reviewModel}`]).toBeNull();
    expect(connection["modelLock_another-model"]).toBeTruthy();
    expect(connection.testStatus).toBe("unavailable");
    expect(connection.errorCode).toBe(429);
  });

  it("offers a bounded quota recheck without shortening the persisted lock", async () => {
    await useQuota();
    const expiry = connection[lock];
    await advance();
    mocks.fetch.mockImplementation(async () => Response.json({
      account_id: accountId, rate_limit: { ...ordinary, limit_reached: true },
    }));
    const unavailable = await getProviderCredentials("codex", null, model);
    expect(unavailable.allRateLimited).toBe(true);
    expect(Date.parse(unavailable.retryAfter) - Date.now()).toBeLessThanOrEqual(30_000);
    expect(Date.parse(unavailable.retryAfter)).toBeGreaterThan(Date.now());
    expect(unavailable.retryAfterHuman).toContain("recheck");
    expect(connection[lock]).toBe(expiry);
    await getProviderCredentials("codex", null, model);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    // Unproved legacy locks do not get the optimistic recheck hint.
    connection[proof] = null;
    expect((await getProviderCredentials("codex", null, model)).retryAfter).toBe(expiry);
  });

  it("does not starve the third account when checks arrive exactly at the throttle interval", async () => {
    await useQuota();
    const accounts = [connection, ...[1, 2].map(i => {
      const id = crypto.randomUUID();
      return { ...connection, id: "other-" + i, providerSpecificData: { chatgptAccountId: id },
        [proof]: { ...connection[proof], id: crypto.randomUUID(), accountId: id } };
    })];
    mocks.read.mockImplementation(async id => accounts.find(c => c.id === id));
    mocks.write.mockClear();
    mocks.write.mockImplementation(async (id, build) => {
      const row = accounts.find(c => c.id === id);
      const patch = build(row);
      if (patch) Object.assign(row, patch);
      return patch ? row : null;
    });
    const originalLocks = accounts.map(c => c[lock]);
    mocks.fetch.mockImplementation(async () => Response.json({ rate_limit: { ...ordinary, allowed: false, limit_reached: true } }));
    const firstTime = Date.now() + 10;
    const clock = vi.spyOn(Date, "now").mockReturnValue(firstTime);
    try {
      await recheckCodexQuotaCandidates(accounts);
      expect(mocks.read.mock.calls.map(([id]) => id)).toEqual(accounts.slice(0, 2).map(c => c.id));
      mocks.read.mockClear();
      clock.mockReturnValue(firstTime + 30_000);
      await recheckCodexQuotaCandidates(accounts);
      expect(mocks.read.mock.calls.map(([id]) => id)).toContain(accounts[2].id);
      expect(mocks.read).toHaveBeenCalledTimes(2);
      expect(accounts.map(c => c[lock])).toEqual(originalLocks);
    } finally {
      clock.mockRestore();
    }
  });

  it("keeps a newer authentication lock when an in-flight quota probe succeeds", async () => {
    await useQuota();
    await advance();
    let finish;
    let started;
    const reading = new Promise(resolve => { started = resolve; });
    mocks.fetch.mockImplementationOnce(() => { started(); return new Promise(resolve => { finish = resolve; }); });
    const selecting = getProviderCredentials("codex", null, model);
    await reading;
    await markAccountUnavailable(connection.id, 401, "authentication", "codex", model);
    finish(Response.json({ rate_limit: ordinary }));
    expect(await selecting).toMatchObject({ allRateLimited: true });
    expect(connection[lock]).toBeTruthy();
    expect(connection[proof]).toBeNull();
    expect(connection.errorCode).toBe(401);
  });

  it("requires trustworthy quota windows and rejects a mismatched upstream account", async () => {
    const malformed = [{}, { ...ordinary, allowed: "true" }, { ...ordinary, primary_window: { used_percent: "0" } },
      { ...ordinary, secondary_window: undefined }, { ...ordinary, secondary_window: { used_percent: 105 } },
      { ...ordinary, limit_reached: true }];
    for (const rate_limit of malformed) {
      mocks.fetch.mockResolvedValueOnce(Response.json({ rate_limit }));
      await expect(getCodexQuotaAvailability("test", null, connection.providerSpecificData))
        .resolves.toMatchObject({ normal: false });
    }
    mocks.fetch.mockResolvedValueOnce(Response.json({ account_id: "different", rate_limit: ordinary }));
    await expect(getCodexQuotaAvailability("test", null, connection.providerSpecificData)).resolves.toBeNull();
    expect(mocks.fetch.mock.calls[0][1].headers["ChatGPT-Account-ID"]).toBe(accountId);
  });

  it("keeps a timed-out probe owned until credential persistence finishes", async () => {
    await useQuota();
    await advance();
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    let entered;
    let release;
    const ready = new Promise(resolve => { entered = resolve; });
    mocks.refresh.mockImplementationOnce(async (_provider, creds) => {
      entered();
      await new Promise(resolve => { release = resolve; });
      return creds;
    });
    try {
      const probe = recheckCodexQuota(connection);
      await ready;
      controller.abort();
      expect(await probe).toBe(false);
      expect(await recheckCodexQuota(connection, { afterReset: true })).toBe(false);
      expect(mocks.refresh).toHaveBeenCalledTimes(1);
      let drained = false;
      const stopping = drainCodexQuotaProbes().then(() => { drained = true; });
      await Promise.resolve();
      expect(drained).toBe(false);
      release();
      await stopping;
      expect(drained).toBe(true);
      expect(mocks.fetch).not.toHaveBeenCalled();
      expect(connection[lock]).toBeTruthy();
    } finally {
      timeout.mockRestore();
      release?.();
    }
  });

  it("only retries a quota 401 via the existing shared refresh and ignores a later network failure", async () => {
    await useQuota();
    await advance();
    mocks.fetch.mockResolvedValueOnce(Response.json({}, { status: 401 })).mockRejectedValueOnce(new Error("offline"));
    mocks.refresh.mockImplementation(async (_provider, creds, options) =>
      options.force ? { ...creds, accessToken: "refreshed" } : creds);
    expect(await recheckCodexQuota(connection, { afterReset: true })).toBe(false);
    expect(connection[lock]).toBeTruthy();
    expect(mocks.fetch.mock.calls[1][1].headers.Authorization).toBe("Bearer refreshed");
    expect(mocks.refresh.mock.calls.filter(([, , options]) => options.force)).toHaveLength(1);
  });
});
