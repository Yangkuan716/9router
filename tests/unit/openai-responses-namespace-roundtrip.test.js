import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

import { FORMATS } from "../../open-sse/translator/formats.js";
import { initState, translateRequest } from "../../open-sse/translator/index.js";
import { openaiResponsesToOpenAIRequest } from "../../open-sse/translator/request/openai-responses.js";
import { openaiToOpenAIResponsesResponse } from "../../open-sse/translator/response/openai-responses.js";
import { translateNonStreamingResponse } from "../../open-sse/handlers/chatCore/nonStreamingHandler.js";
import { handleForcedSSEToJson } from "../../open-sse/handlers/chatCore/sseToJsonHandler.js";

const fn = (name) => ({ type: "function", name, parameters: { type: "object", properties: { arg: { type: "string" } } } });
const namespace = (name, tools) => ({ type: "namespace", name, tools });
const translate = (body) => openaiResponsesToOpenAIRequest("gpt-5", body, true, null);

describe("Responses namespace tools across a Chat bridge", () => {
  it("assigns unique, deterministic, reversible aliases even for ambiguous names and reserved aliases", () => {
    const reserved = `ns_${createHash("sha256").update(JSON.stringify(["mcp__fx", "echo"])).digest("hex").slice(0, 32)}`;
    const tools = [namespace("mcp__fx", [fn("echo")]), namespace("mcp", [fn("fx__echo")]), fn("mcp__fx__echo"), fn(reserved)];
    const out = translate({ input: "hi", tools });
    const names = out.tools.map(t => t.function.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names[0]).not.toBe(reserved);
    expect(out._namespaceToolMap[names[0]]).toEqual({ namespace: "mcp__fx", name: "echo" });
    expect(out._namespaceToolMap[names[1]]).toEqual({ namespace: "mcp", name: "fx__echo" });
    expect(translate({ input: "hi", tools: [...tools].reverse() })._namespaceToolMap).toEqual(out._namespaceToolMap);
    expect(out.tools[0].function.parameters).toEqual(tools[0].tools[0].parameters);
  });

  it("maps namespaced history and tool choice to the same aliases without altering IDs or arguments", () => {
    const args = '{"arg":"two__parts"}';
    const tool = namespace("mcp__server", [fn("run")]);
    const out = translate({
      input: [
        { type: "additional_tools", role: "developer", tools: [tool] },
        { type: "function_call", namespace: "mcp__server", name: "run", call_id: "call_A", arguments: args },
        { type: "function_call_output", call_id: "call_A", output: "ok" },
        { type: "message", role: "user", content: "continue" },
      ],
      tool_choice: { type: "function", namespace: "mcp__server", name: "run" },
    });
    const alias = out.tools[0].function.name;
    expect(out.messages.find(m => m.role === "assistant").tool_calls[0]).toMatchObject({ id: "call_A", function: { name: alias, arguments: args } });
    expect(out.messages.find(m => m.role === "tool")).toMatchObject({ tool_call_id: "call_A", content: "ok" });
    expect(out.tool_choice).toEqual({ type: "function", function: { name: alias } });
  });

  it("preserves namespace metadata when pivoting through Chat to another provider", () => {
    const out = translateRequest(FORMATS.OPENAI_RESPONSES, FORMATS.CLAUDE, "claude-sonnet-4.6", {
      input: "hi", tools: [namespace("mcp__server", [fn("run")])],
    }, true, {}, "claude");
    expect(Object.values(out._namespaceToolMap)).toContainEqual({ namespace: "mcp__server", name: "run" });
  });

  it.each(["function", "custom"])("restores a namespaced %s call in stream and JSON responses", (type) => {
    const tool = type === "custom" ? { type: "custom", name: "run", format: { type: "text" } } : fn("run");
    const translated = translate({ input: "hi", tools: [namespace("mcp__server", [tool])] });
    const alias = translated.tools[0].function.name;
    const args = type === "custom" ? '{"input":"hello"}' : '{"arg":"hello"}';
    const customToolNames = new Set(translated._customToolNames || []);
    const state = { ...initState(FORMATS.OPENAI_RESPONSES), customToolNames, namespaceToolMap: translated._namespaceToolMap, targetFormat: FORMATS.OPENAI };
    const chunks = [
      { id: "chat", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: alias, arguments: args } }] } }] },
      { id: "chat", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    ];
    const events = chunks.flatMap(chunk => openaiToOpenAIResponsesResponse(chunk, state));
    const streamItem = events.find(e => e.event === "response.output_item.done").data.item;
    const chat = { id: "chat", choices: [{ message: { tool_calls: [{ id: "call_1", function: { name: alias, arguments: args } }] }, finish_reason: "tool_calls" }] };
    const jsonItem = translateNonStreamingResponse(chat, FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES, customToolNames, translated._namespaceToolMap).output[0];
    for (const item of [streamItem, jsonItem]) {
      expect(item).toMatchObject({ type: type === "custom" ? "custom_tool_call" : "function_call", namespace: "mcp__server", name: "run", call_id: "call_1" });
      expect(type === "custom" ? item.input : item.arguments).toBe(type === "custom" ? "hello" : args);
    }
  });

  it("restores namespace in forced-SSE-to-JSON responses", async () => {
    const translated = translate({ input: "hi", tools: [namespace("mcp__server", [fn("run")])] });
    const alias = translated.tools[0].function.name;
    const chunk = { id: "chat", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: alias, arguments: '{"arg":"hello"}' } }] }, finish_reason: "tool_calls" }] };
    const response = new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    const result = await handleForcedSSEToJson({ providerResponse: response, sourceFormat: FORMATS.OPENAI_RESPONSES, targetFormat: FORMATS.OPENAI,
      provider: "fixture", model: "gpt-5", body: {}, stream: false, requestStartTime: Date.now(), connectionId: "fixture", namespaceToolMap: translated._namespaceToolMap, trackDone: vi.fn(), appendLog: vi.fn() });
    const json = await result.response.json();
    expect(json.output[0]).toMatchObject({ namespace: "mcp__server", name: "run", call_id: "call_1", arguments: '{"arg":"hello"}' });
  });

  it("streams argument fragments that arrive before the call ID and name", () => {
    const state = { ...initState(FORMATS.OPENAI_RESPONSES), targetFormat: FORMATS.OPENAI };
    const chunks = [
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"arg":' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "run", arguments: '"ok"}' } }] } }] },
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    ];
    const events = chunks.flatMap(chunk => openaiToOpenAIResponsesResponse(chunk, state));
    const deltas = events.filter(event => event.event === "response.function_call_arguments.delta").map(event => event.data.delta).join("");
    expect(deltas).toBe('{"arg":"ok"}');
    expect(events.find(event => event.event === "response.output_item.done").data.item).toMatchObject({ call_id: "call_1", arguments: deltas });
  });
});
