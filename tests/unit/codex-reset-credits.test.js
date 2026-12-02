import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  proxyAwareFetch: vi.fn(),
  getProviderConnectionById: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(),
  checkAndRefreshToken: vi.fn(),
  recheckCodexQuota: vi.fn(),
}));

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: mocks.proxyAwareFetch }));
vi.mock("open-sse/index.js", () => ({}));
vi.mock("@/lib/localDb", () => ({ getProviderConnectionById: mocks.getProviderConnectionById }));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: mocks.resolveConnectionProxyConfig }));
vi.mock("@/sse/services/codexQuota.js", () => ({ recheckCodexQuota: mocks.recheckCodexQuota }));
vi.mock("@/sse/services/tokenRefresh.js", () => ({ checkAndRefreshToken: mocks.checkAndRefreshToken }));

import { GET, POST } from "../../src/app/api/usage/[connectionId]/codex-reset-credits/route.js";
import { getCodexRateLimitResetCredits, selectCodexResetCredit } from "../../open-sse/services/usage/codex.js";

const credit = (id, fields = {}) => ({
  id, status: "available", reset_type: "codex_rate_limits", granted_at: "2026-06-17T00:00:00Z",
  expires_at: null, ...fields,
});
const list = (...credits) => Response.json({ available_count: credits.length, credits });
const context = { params: Promise.resolve({ connectionId: "conn_1" }) };
const url = "http://localhost/api/usage/conn_1/codex-reset-credits";
const get = async () => (await GET(new Request(url), context)).json();
const post = (account, creditId, resume) => POST(new Request(url, {
  method: "POST", body: JSON.stringify({ account, creditId, resume }),
}), context);
const calls = method => mocks.proxyAwareFetch.mock.calls.filter(([, options]) => options.method === method);

describe("Codex reset credits", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getProviderConnectionById.mockResolvedValue({
      id: "conn_1", provider: "codex", isActive: true, authType: "oauth", accessToken: "old-token",
      refreshToken: "test-refresh-token", providerSpecificData: { chatgptAccountId: crypto.randomUUID() },
    });
    mocks.resolveConnectionProxyConfig.mockResolvedValue({ connectionProxyEnabled: true, connectionProxyUrl: "http://proxy.local" });
    mocks.checkAndRefreshToken.mockImplementation(async (_provider, connection, { force }) => ({
      ...connection, accessToken: force ? "new-token" : connection.accessToken,
    }));
  });

  it("selects the earliest eligible credit and uses a no-expiry card last", async () => {
    mocks.proxyAwareFetch.mockResolvedValueOnce(list(
      credit("none"), credit("later", { expires_at: "2050-08-01T00:00:00Z" }),
      credit("soon", { expires_at: "2050-07-01T00:00:00Z" }),
      credit("expired", { expires_at: "2000-01-01T00:00:00Z" }),
      credit("bad", { expires_at: "invalid" }),
      credit("other", { reset_type: "other", expires_at: "2050-06-01T00:00:00Z" }),
      credit("redeemed", { status: "redeemed" }),
    ));
    const result = await get();
    expect(result.nextCredit).toEqual(expect.objectContaining({
      id: "soon", status: "available", resetType: "codex_rate_limits", expiresAt: "2050-07-01T00:00:00.000Z",
    }));
    expect(selectCodexResetCredit(result.credits, Date.parse("2051-01-01"))?.id).toBe("none");
  });

  it("distinguishes a missing expiry from an explicit no-expiry credit", async () => {
    const missing = credit("a-missing", { expires_at: undefined });
    const none = credit("z-none");
    mocks.proxyAwareFetch.mockResolvedValueOnce(list(missing, none)).mockResolvedValueOnce(list(missing, none));
    const result = await get();
    expect(result.credits.find(c => c.id === missing.id)).not.toHaveProperty("expiresAt");
    expect(result.nextCredit).toMatchObject({ id: none.id, expiresAt: null });
    expect(selectCodexResetCredit(result.credits.filter(c => c.id === missing.id))).toBeNull();
    expect((await post(result.account, missing.id)).status).toBe(409);
    expect(calls("POST")).toHaveLength(0);
  });

  it("retries a rejected list/consume after OAuth refresh on the exact same account and card", async () => {
    mocks.proxyAwareFetch
      .mockResolvedValueOnce(Response.json({ error: "invalid_token" }, { status: 401 }))
      .mockResolvedValueOnce(list(credit("a")))
      .mockResolvedValueOnce(list(credit("a")))
      .mockResolvedValueOnce(Response.json({}, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ code: "reset", windows_reset: 2, credit: { id: "a" } }));
    const { account, nextCredit } = await get();
    expect(nextCredit.id).toBe("a");
    const response = await post(account, "a");
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload).toMatchObject({ reset: true, windows_reset: 2 });
    expect(mocks.recheckCodexQuota).toHaveBeenCalledWith(expect.objectContaining({ id: "conn_1" }), { afterReset: true });
    expect(calls("POST")).toHaveLength(2);
    const [first, second] = calls("POST");
    expect(first[1]).toMatchObject({ noReplay: true, redirect: "error" });
    expect(first[1].headers["ChatGPT-Account-ID"]).toBe(calls("GET")[0][1].headers["ChatGPT-Account-ID"]);
    expect(second[1].headers["ChatGPT-Account-ID"]).toBe(first[1].headers["ChatGPT-Account-ID"]);
    expect(second[1].headers.Authorization).toBe("Bearer new-token");
    expect(JSON.parse(first[1].body)).toEqual({ redeem_request_id: payload.redeemRequestId, credit_id: "a" });
    expect(second[1].body).toBe(first[1].body);
    expect(second[2]).toMatchObject({ strictProxy: true, connectionProxyUrl: "http://proxy.local" });
  });

  it("blocks concurrent claims and duplicate spends even when the upstream list is stale", async () => {
    let settle;
    let started;
    const ready = new Promise(resolve => { started = resolve; });
    const consume = new Promise(resolve => { settle = resolve; });
    mocks.proxyAwareFetch.mockImplementation(async (_, request) => {
      if (request.method === "GET") return list(credit("a"), credit("b"));
      started();
      return consume;
    });
    const { account } = await get();
    const first = post(account, "a");
    await ready;
    expect((await post(account, "a")).status).toBe(409);
    expect((await post(account, "b")).status).toBe(409);
    settle(Response.json({ code: "reset", windows_reset: 2 }));
    expect((await first).status).toBe(200);
    expect((await post(account, "a")).status).toBe(409);
    expect(calls("POST")).toHaveLength(1);
  });

  it("holds an unknown operation across requests until upstream confirms the original card is unavailable", async () => {
    let lost = false;
    let redeemed = false;
    mocks.proxyAwareFetch.mockImplementation(async (_, request) => {
      if (request.method === "GET") return list(credit("a", { status: redeemed ? "redeemed" : "available" }), credit("b"));
      if (!lost) {
        lost = true;
        throw new DOMException("Upstream response timed out", "TimeoutError");
      }
      return Response.json({ code: "reset", windows_reset: 2 });
    });
    const { account } = await get();
    expect(await (await post(account, "a")).json()).toMatchObject({ code: "redemption_pending" });
    expect(await get()).toMatchObject({ pendingCreditId: "a", nextCredit: null });
    expect(await (await post(account, "b")).json()).toMatchObject({ code: "redemption_pending" });
    expect(calls("POST")).toHaveLength(1);
    redeemed = true;
    expect(await (await post(account, "b")).json()).toMatchObject({ code: "credit_resolved" });
    expect((await get()).nextCredit.id).toBe("b");
    expect((await post(account, "b")).status).toBe(200);
    expect(calls("POST")).toHaveLength(2);
  });

  it("resumes only an explicitly confirmed original operation with the same idempotency key", async () => {
    let sendCount = 0;
    let release;
    let started;
    const entered = new Promise(resolve => { started = resolve; });
    mocks.proxyAwareFetch.mockImplementation(async (_, request) => {
      if (request.method === "GET") return list(credit("a"), credit("b"));
      sendCount++;
      if (sendCount === 1) throw new DOMException("Unknown outcome", "TimeoutError");
      started();
      return new Promise(resolve => { release = resolve; });
    });
    const { account } = await get();
    expect((await post(account, "a")).status).toBe(409);
    expect(await get()).toMatchObject({ pendingCreditId: "a", resumableCredit: { id: "a" }, nextCredit: null });
    expect((await post(account, "b", true)).status).toBe(409);
    expect((await post(account, "a")).status).toBe(409);
    const resumed = post(account, "a", true);
    await entered;
    expect((await post(account, "a", true)).status).toBe(409);
    expect((await get()).resumableCredit).toBeNull();
    expect(calls("POST")).toHaveLength(2);
    expect(calls("POST")[1][1].body).toEqual(calls("POST")[0][1].body);
    release(Response.json({ code: "reset", windows_reset: 2 }));
    expect((await resumed).status).toBe(200);
    expect((await post(account, "a", true)).status).toBe(409);
  });

  it("retains an unknown original operation after a rejected recovery authorization", async () => {
    let sends = 0;
    mocks.proxyAwareFetch.mockImplementation(async (_, request) => {
      if (request.method === "GET") return list(credit("a"), credit("b"));
      if (++sends === 1) throw new DOMException("Unknown outcome", "TimeoutError");
      return Response.json({ error: "unauthorized" }, { status: 401 });
    });
    const { account } = await get();
    expect((await post(account, "a")).status).toBe(409);
    expect((await post(account, "a", true)).status).toBe(401);
    expect(await get()).toMatchObject({ pendingCreditId: "a", nextCredit: null });
    expect((await post(account, "b")).status).toBe(409);
    expect(calls("POST").every(([, request]) => request.body === calls("POST")[0][1].body)).toBe(true);
  });

  it("reports an idempotent already-redeemed result as successful without consuming another card", async () => {
    let sends = 0;
    mocks.proxyAwareFetch.mockImplementation(async (_, request) => {
      if (request.method === "GET") return list(credit("a"), credit("b"));
      if (++sends === 1) throw new DOMException("Unknown outcome", "TimeoutError");
      return Response.json({ code: "already_redeemed", windows_reset: 0 });
    });
    const { account } = await get();
    expect((await post(account, "a")).status).toBe(409);
    const resumed = await post(account, "a", true);
    expect(resumed.status).toBe(200);
    expect(await resumed.json()).toMatchObject({ code: "already_redeemed", reset: true, credit: { id: "a" } });
    expect(calls("POST")).toHaveLength(2);
    expect(calls("POST")[1][1].body).toBe(calls("POST")[0][1].body);
    expect(mocks.recheckCodexQuota).toHaveBeenCalledTimes(1);
  });

  it("never substitutes another card after confirmation or sends an unbound redemption", async () => {
    mocks.proxyAwareFetch.mockResolvedValueOnce(list(credit("a"))).mockResolvedValueOnce(list(credit("b")));
    const { account } = await get();
    expect((await post(account, "a")).status).toBe(409);
    expect((await post("another-account", "b")).status).toBe(409);
    expect((await post(account)).status).toBe(400);
    expect(calls("POST")).toHaveLength(0);
  });

  it("surfaces structured list errors with their actual HTTP status", async () => {
    mocks.proxyAwareFetch.mockResolvedValue(Response.json({ error: { message: "Reset credits unavailable" } }, { status: 403 }));
    await expect(getCodexRateLimitResetCredits("token")).rejects.toMatchObject({ message: "Reset credits unavailable", status: 403 });
  });
});
