import { beforeEach, describe, expect, it, vi } from "vitest";

const { executeMock, saveUsageMock } = vi.hoisted(() => ({ executeMock: vi.fn(), saveUsageMock: vi.fn(async () => {}) }));
vi.mock("../../open-sse/executors/index.js", () => ({ getExecutor: () => ({ noAuth: true, execute: executeMock }) }));
vi.mock("../../open-sse/utils/requestLogger.js", () => ({ createRequestLogger: async () => ({
  logClientRawRequest: vi.fn(), logRawRequest: vi.fn(), logTargetRequest: vi.fn(), logProviderResponse: vi.fn(),
  logConvertedResponse: vi.fn(), logError: vi.fn(), appendConvertedChunk: vi.fn(), appendOpenAIChunk: vi.fn(),
}) }));
vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(), appendRequestLog: vi.fn(async () => {}), saveRequestDetail: vi.fn(async () => {}), saveRequestUsage: saveUsageMock,
}));

const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
const tools = [{ type: "namespace", name: "mcp__docs", tools: [{ type: "function", name: "lookup", parameters: { type: "object", properties: {} } }] }];

async function run(provider, body, onRequestSuccess) {
  return handleChatCore({ body, onRequestSuccess, modelInfo: { provider, model: "gpt-5" },
    credentials: { apiKey: "fixture", providerSpecificData: {} }, connectionId: "fixture", sourceFormatOverride: "openai-responses",
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() }, rtkEnabled: false, headroomEnabled: false,
    cavemanEnabled: false, ponytailEnabled: false, pxpipeEnabled: false,
    clientRawRequest: { endpoint: "/v1/responses", body, headers: { accept: body.stream ? "text/event-stream" : "application/json" } },
  });
}

describe("native and bridged Responses dispatch", () => {
  beforeEach(() => vi.clearAllMocks());

  it("routes native OpenAI Responses input, reasoning and cache settings to the Responses endpoint", async () => {
    executeMock.mockResolvedValue({ response: new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } }), url: "fixture", headers: {} });
    const body = { model: "gpt-5", input: "hello", stream: true, reasoning: { effort: "high", summary: "detailed" }, prompt_cache_key: "fixture-session", store: true };
    await run("openai", structuredClone(body));
    const sent = executeMock.mock.calls[0][0];
    expect(sent.credentials.runtimeTransport.baseUrl).toBe("https://api.openai.com/v1/responses");
    expect(sent.body).toMatchObject(body);
  });

  it("retains separate failure records for multiple dispatches", async () => {
    executeMock.mockImplementation(async () => ({
      response: Response.json({ error: { message: "Model capacity exceeded" } }, { status: 503 }),
      url: "fixture", headers: {}, replaySafe: true,
    }));
    for (let i = 0; i < 3; i++) {
      await run("openai", { model: "gpt-5", input: "hello", stream: false });
    }
    expect(executeMock).toHaveBeenCalledTimes(3);
    const records = saveUsageMock.mock.calls.map(([entry]) => entry);
    expect(records).toHaveLength(3);
    expect(records.every(entry => entry.status === "failed_503" && entry.latency.total >= 0)).toBe(true);
    expect(new Set(records.map(entry => entry.attemptId)).size).toBe(3);
  });

  it.each([["openai", false], ["openai", true], ["openai-compatible-chat-fixture", false]])("rejects a 200 error envelope for %s (stream=%s) without clearing health or replay", async (provider, stream) => {
    executeMock.mockResolvedValue({
      response: Response.json({ error: { message: "upstream failed" } }),
      url: "fixture", headers: {},
    });
    const onRequestSuccess = vi.fn();
    const result = await run(provider, { model: "gpt-5", input: "hello", stream }, onRequestSuccess);
    expect(result.success).toBe(false);
    expect(result.response.status).toBe(502);
    expect(result.replaySafe).not.toBe(true);
    expect(executeMock).toHaveBeenCalledTimes(1);
    expect(onRequestSuccess).not.toHaveBeenCalled();
    expect(saveUsageMock).toHaveBeenCalledWith(expect.objectContaining({ status: "failed_502" }));
  });

  it("limits no-replay dispatch to the relevant provider families", async () => {
    for (const [provider, expected] of [["codex", true], ["openai", true], ["openai-compatible-chat-fixture", true], ["api-airforce", false]]) {
      executeMock.mockResolvedValueOnce({ response: Response.json({ choices: [{ message: { content: "ok" } }] }), url: "fixture", headers: {} });
      await run(provider, { model: "gpt-5", input: "hello", stream: false });
      expect(executeMock.mock.calls.at(-1)[0].noReplay).toBe(expected);
    }
  });

  it.each(["json", "stream", "forced"])("restores the client namespace end-to-end through %s output", async (mode) => {
    executeMock.mockImplementation(async ({ body }) => {
      expect(body._namespaceToolMap).toBeUndefined();
      const alias = body.tools[0].function.name;
      const call = { id: "call_1", type: "function", function: { name: alias, arguments: '{"q":"hello"}' } };
      const chunk = { id: "chat", model: "gpt-5", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...call }] }, finish_reason: "tool_calls" }] };
      const response = mode === "json"
        ? new Response(JSON.stringify({ id: "chat", choices: [{ message: { role: "assistant", tool_calls: [call] }, finish_reason: "tool_calls" }] }), { headers: { "content-type": "application/json" } })
        : new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      return { response, url: "fixture", headers: {} };
    });
    const provider = mode === "forced" ? "api-airforce" : "openai-compatible-chat-fixture";
    const result = await run(provider, { model: "gpt-5", input: "hello", stream: mode === "stream", tools });
    expect(result.success).toBe(true);
    const raw = await result.response.text();
    if (mode === "stream") {
      const events = raw.split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
      expect(events.find(event => event.type === "response.output_item.done")?.item).toMatchObject({ namespace: "mcp__docs", name: "lookup", call_id: "call_1", arguments: '{"q":"hello"}' });
    } else {
      expect(JSON.parse(raw).output[0]).toMatchObject({ namespace: "mcp__docs", name: "lookup", call_id: "call_1", arguments: '{"q":"hello"}' });
    }
  });
});
