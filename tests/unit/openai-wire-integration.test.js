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
const { DefaultExecutor } = await import("../../open-sse/executors/default.js");
const tools = [{ type: "namespace", name: "mcp__docs", tools: [{ type: "function", name: "lookup", parameters: { type: "object", properties: {} } }] }];

async function run(provider, body, onRequestSuccess, sourceFormatOverride = "openai-responses", credentials = { apiKey: "fixture", providerSpecificData: {} }) {
  return handleChatCore({ body, onRequestSuccess, modelInfo: { provider, model: body.model || "gpt-5" },
    credentials, connectionId: "fixture", sourceFormatOverride,
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() }, rtkEnabled: false, headroomEnabled: false,
    cavemanEnabled: false, ponytailEnabled: false, pxpipeEnabled: false,
    clientRawRequest: { endpoint: sourceFormatOverride === "openai" ? "/v1/chat/completions" : "/v1/responses", body, headers: { accept: body.stream ? "text/event-stream" : "application/json" } },
  });
}

describe("native and bridged Responses dispatch", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([false, true])("receives and records real OpenAI usage trailers (client stream=%s)", async (stream) => {
    const usage = { prompt_tokens: 120, completion_tokens: 4, total_tokens: 124 };
    executeMock.mockImplementationOnce(async (args) => {
      const sent = new DefaultExecutor("openai").transformRequest(args.model, args.body, args.stream, args.credentials);
      const chunks = [
        { id: "chat_usage", model: "gpt-6-luna", choices: [{ index: 0, delta: { role: "assistant", content: "OK" } }], usage: null },
        { id: "chat_usage", model: "gpt-6-luna", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: null },
      ];
      if (sent.stream_options?.include_usage === true) {
        chunks.push({ id: "chat_usage", model: "gpt-6-luna", choices: [], usage });
      }
      return { response: new Response(chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } }), url: "fixture", headers: {} };
    });
    const result = await run("openai", { model: "gpt-6-luna", messages: [{role: "user", content: "Reply exactly OK."}], stream }, undefined, "openai");
    expect(result.success).toBe(true);
    const raw = await result.response.text();
    const response = stream
      ? raw.split("\n").filter(l => l.startsWith("data: {")).map(l => JSON.parse(l.slice(6))).find(e => e.usage?.total_tokens === 124)
      : JSON.parse(raw);
    expect(response?.usage).toMatchObject(usage);
    expect(saveUsageMock).toHaveBeenCalledTimes(1);
    expect(saveUsageMock).toHaveBeenCalledWith(expect.objectContaining({
      provider: "openai", model: "gpt-6-luna",
      tokens: expect.objectContaining({ prompt_tokens: 120, completion_tokens: 4 }),
    }));
  });

  it.each([false, true])("passes native OpenAI Responses, tools, continuity and real usage unchanged (stream=%s)", async stream => {
    const model = "gpt-6-future-test";
    const body = { model, stream, input: [{ role: "user", content: [{ type: "input_text", text: "hello" }, { type: "input_image", image_url: "data:image/png;base64,YQ==" }, {type: "input_file", file_id: "file_x"} ] }, {type: "reasoning", id: "rs_x", encrypted_content: "blob"}],
      previous_response_id: "resp_prev", reasoning: {effort: "xhigh", summary: "auto"}, prompt_cache_key: "fixture", store: false, include: ["reasoning.encrypted_content"],
      tools: [...tools, {type: "custom", name: "apply_patch"}, {type: "function", name: "run", parameters: {type: "object"}}], parallel_tool_calls: true };
    const usage = {input_tokens: 123, output_tokens: 17, total_tokens: 140, input_tokens_details: {cached_tokens: 80}, output_tokens_details: {reasoning_tokens: 10}};
    const response = {id: "resp_native", object: "response", status: "completed", model, output: [{type: "reasoning", id: "rs_x", encrypted_content: "blob"}], usage};
    const event = {type: "response.completed", response, sequence_number: 5};
    executeMock.mockImplementationOnce(async args => {
      const executor = new DefaultExecutor("openai");
      expect(executor.buildUrl(args.model, args.stream, 0, args.credentials)).toBe("https://api.openai.com/v1/responses");
      expect(args.stream).toBe(stream);
      expect(executor.transformRequest(args.model, args.body, args.stream, args.credentials)).toEqual(body);
      return {response: stream ? new Response(`event: response.completed\ndata: ${JSON.stringify(event)}\n\n`, {headers: {"content-type": "text/event-stream"}}) : Response.json(response), url: "fixture", headers: {}};
    });
    const result = await run("openai", structuredClone(body));
    expect(result.success).toBe(true);
    const raw = await result.response.text();
    if (stream) expect(raw).toBe(`event: response.completed\ndata: ${JSON.stringify(event)}\n\n`);
    else expect(JSON.parse(raw)).toEqual(response);
    expect(saveUsageMock).toHaveBeenCalledWith(expect.objectContaining({tokens: expect.objectContaining({prompt_tokens: 123, completion_tokens: 17, cached_tokens: 80, reasoning_tokens: 10})}));
  });

  it("isolates simultaneous native Responses and Chat transports on the same credentials", async () => {
    const credentials = {apiKey: "fixture", providerSpecificData: {}};
    executeMock.mockImplementation(async args => {
      await Promise.resolve();
      const executor = new DefaultExecutor("openai");
      const url = executor.buildUrl(args.model, args.stream, 0, args.credentials);
      const sent = executor.transformRequest(args.model, args.body, args.stream, args.credentials);
      expect(executor.buildHeaders(args.credentials).Authorization).toBe("Bearer fixture");
      if (sent.input) {
        expect(url).toBe("https://api.openai.com/v1/responses");
        expect(sent.stream_options).toBeUndefined();
        return {response: Response.json({object: "response", id: "resp_test", status: "completed", output: [], usage: {input_tokens: 2, output_tokens: 1, total_tokens: 3}}), url, headers: {}};
      }
      expect(url).toBe("https://api.openai.com/v1/chat/completions");
      expect(sent.stream_options.include_usage).toBe(true);
      return {response: Response.json({id: "chat_test", choices: [{message: {content: "ok"}}], usage: {prompt_tokens: 2, completion_tokens: 1, total_tokens: 3}}), url, headers: {}};
    });
    const results = await Promise.all([run("openai", {model: "gpt-6-test", input: "hello", stream: false}, undefined, "openai-responses", credentials), run("openai", {model: "gpt-6-test", messages: [{role: "user", content: "hello"}], stream: false}, undefined, "openai", credentials)]);
    expect(results.every(r => r.success)).toBe(true);
    expect(credentials.runtimeTransport).toBeUndefined();
  });

  it("does not claim native Responses success when the stream ends without a terminal event", async () => {
    executeMock.mockResolvedValueOnce({response: new Response('event: response.created\ndata: {"type":"response.created","response":{"id":"resp_test"}}\n\n', {headers: {"content-type": "text/event-stream"}}), url: "fixture", headers: {}});
    const onRequestSuccess = vi.fn();
    const result = await run("openai", {model: "gpt-6-test", input: "hello", stream: true}, onRequestSuccess);
    expect(await result.response.text()).toContain("response.failed");
    expect(onRequestSuccess).not.toHaveBeenCalled();
    expect(saveUsageMock).not.toHaveBeenCalled();
  });

  it("routes configured OpenAI-compatible Responses input without losing reasoning or cache settings", async () => {
    executeMock.mockResolvedValue({ response: new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } }), url: "fixture", headers: {} });
    const body = { model: "gpt-5", input: "hello", stream: true, reasoning: { effort: "high", summary: "detailed" }, prompt_cache_key: "fixture-session", store: true };
    await run("openai-compatible-responses-fixture", structuredClone(body));
    const sent = executeMock.mock.calls[0][0];
    expect(sent.body).toMatchObject(body);
    expect(sent.body.reasoning_effort).toBeUndefined();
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
    expect(saveUsageMock).not.toHaveBeenCalled();
  });

  it("limits no-replay dispatch to the relevant provider families", async () => {
    for (const [provider, expected] of [["codex", true], ["openai", true], ["openai-compatible-chat-fixture", true], ["api-airforce", false]]) {
      executeMock.mockResolvedValueOnce({ response: Response.json({ choices: [{ message: { content: "ok" } }] }), url: "fixture", headers: {} });
      await run(provider, { model: "gpt-5", input: "hello", stream: false });
      expect(executeMock.mock.calls.at(-1)[0].noReplay).toBe(expected);
    }
  });

  it.each([false, true])("preserves real Antigravity Responses tool semantics (stream=%s)", async (stream) => {
    const model = "gemini-4-hydrogen-high";
    const custom = { type: "custom", name: "apply_patch", description: "Apply a patch" };
    const body = { model, input: "hello", stream, tools: [...tools, custom] };
    executeMock.mockImplementation(async ({ body: translated }) => {
      expect(translated._namespaceToolMap).toBeUndefined();
      expect(translated._customToolNames).toBeUndefined();
      const declarations = translated.request.tools.flatMap(t => t.functionDeclarations || []);
      const alias = declarations.find(t => t.name !== "apply_patch").name;
      expect(declarations.map(t => t.name)).toContain("apply_patch");
      const response = { response: { responseId: "ag-response", candidates: [{ index: 0, content: {
        role: "model", parts: [
          { functionCall: { id: "namespace-call", name: alias, args: { q: "hello" } } },
          { functionCall: { id: "custom-call", name: "apply_patch", args: { input: "patch content" } } }
        ]
      }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 5, thoughtsTokenCount: 9, cachedContentTokenCount: 80, totalTokenCount: 114 } } };
      return { response: stream
        ? new Response(`data: ${JSON.stringify(response)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
        : Response.json(response), url: "fixture", headers: {} };
    });
    const result = await run("antigravity", body);
    expect(result.success).toBe(true);
    const raw = await result.response.text();
    const output = stream
      ? raw.split("\n").filter(l => l.startsWith("data: {")).map(l => JSON.parse(l.slice(6))).filter(e => e.type === "response.output_item.done").map(e => e.item)
      : JSON.parse(raw).output;
    expect(output).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "function_call", namespace: "mcp__docs", name: "lookup", arguments: '{"q":"hello"}' }),
      expect.objectContaining({ type: "custom_tool_call", name: "apply_patch", input: "patch content" })
    ]));
    const usage = stream ? raw.split("\n").filter(l => l.startsWith("data: {")).map(l => JSON.parse(l.slice(6))).find(e => e.type === "response.completed")?.response?.usage : JSON.parse(raw).usage;
    expect(usage).toMatchObject({input_tokens: 100, output_tokens: 14, total_tokens: 114, input_tokens_details: {cached_tokens: 80}, output_tokens_details: {reasoning_tokens: 9}});
    expect(saveUsageMock).toHaveBeenCalledWith(expect.objectContaining({tokens: expect.objectContaining({prompt_tokens: 100, completion_tokens: 14})}));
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
