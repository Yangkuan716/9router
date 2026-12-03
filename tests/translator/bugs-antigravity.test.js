// Real Antigravity-MITM requests (Gemini-internal: { request: { contents, ... } }) → OpenAI.
import { describe, it, expect } from "vitest";
import "./registerAll.js";
import { translateRequest, translateResponse, initState } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { AntigravityExecutor } from "../../open-sse/executors/antigravity.js";
import { openaiToAntigravityRequest } from "../../open-sse/translator/request/openai-to-gemini.js";
import { ANTIGRAVITY_DEFAULT_SYSTEM } from "../../open-sse/config/appConstants.js";

const AG2O = (req) =>
  translateRequest(FORMATS.ANTIGRAVITY, FORMATS.OPENAI, "m", { request: req }, true, null, null);

describe("Antigravity → OpenAI", () => {
  // antigravity-to-openai.js — content with BOTH functionResponse and functionCall/text
  // previously returned toolResults early → dropped tool calls / text (fixed in #2225)
  it("functionResponse + functionCall in same content keeps both", () => {
    const out = AG2O({
      contents: [{
        role: "model",
        parts: [
          { functionResponse: { id: "c1", name: "prev", response: { result: "done" } } },
          { functionCall: { id: "c2", name: "next", args: {} } },
        ],
      }],
    });
    const json = JSON.stringify(out);
    expect(json, "functionCall lost when sharing content with functionResponse").toContain("\"next\"");
  });

  // antigravity-to-openai.js:167 — functionCall without id gets a random Date.now() id
  // KNOWN BUG: unstable id breaks matching with its functionResponse
  it("functionCall without id keeps a stable matchable id", () => {
    const out = AG2O({
      contents: [
        { role: "model", parts: [{ functionCall: { name: "search", args: { q: "x" } } }] },
        { role: "user", parts: [{ functionResponse: { name: "search", response: { result: "r" } } }] },
      ],
    });
    const asst = out.messages.find((m) => m.tool_calls);
    const tool = out.messages.find((m) => m.role === "tool");
    expect(tool?.tool_call_id, "id mismatch between call and response").toBe(asst?.tool_calls?.[0]?.id);
  });

  // antigravity-to-openai.js:144-147 — signature-only part handling (regression guard)
  it("signature-only part does not produce empty text", () => {
    const out = AG2O({
      contents: [{ role: "model", parts: [{ thoughtSignature: "sig", text: "" }] }],
    });
    const asst = out.messages.find((m) => m.role === "assistant");
    const content = asst?.content;
    const hasEmpty = Array.isArray(content)
      ? content.some((c) => c.type === "text" && c.text === "")
      : content === "";
    expect(hasEmpty, "empty text part emitted").toBe(false);
  });
});

describe("Antigravity → Claude", () => {
  it("tool call input_json_delta includes Anthropic index", () => {
    const state = initState(FORMATS.CLAUDE);
    const events = translateResponse(FORMATS.ANTIGRAVITY, FORMATS.CLAUDE, {
      response: {
        responseId: "resp-1",
        modelVersion: "gemini-pro-agent",
        candidates: [{
          content: {
            role: "model",
            parts: [{ functionCall: { name: "bash", args: { command: "git status" } } }],
          },
          finishReason: "STOP",
          index: 0,
        }],
      },
    }, state);

    const jsonDelta = events.find(
      (event) => event.type === "content_block_delta" && event.delta?.type === "input_json_delta"
    );
    expect(jsonDelta).toMatchObject({ index: expect.any(Number) });
    expect(JSON.parse(jsonDelta.delta.partial_json)).toEqual({ command: "git status" });
  });
});

describe("Antigravity executor", () => {
  it("converts real Responses-style namespace schemas and cleans the final Antigravity wire request", () => {
    const model = "gemini-4-hydrogen-high";
    const credentials = { projectId: "project-1", connectionId: "conn-1" };
    const params = { type: "object", properties: {
      query: { type: "string", encrypted: true, strict: false, cache_control: {type: "ephemeral"} },
      encrypted: { type: "string", description: "An actual parameter" },
      options: { type: "array", items: { type: "object", properties: { secret: { type: "string", encrypted: true } } } },
    }, required: ["query", "encrypted"] };
    const body = { model, input: "Find a value", stream: true, tools: [
      {type: "namespace", name: "mcp__fixture", tools: [{type: "function", name: "lookup", parameters: params}]},
      {type: "custom", name: "apply_patch", description: "Raw patch"},
    ] };
    const translated = translateRequest(FORMATS.OPENAI_RESPONSES, FORMATS.ANTIGRAVITY, model, structuredClone(body), true, credentials, "antigravity");
    const out = new AntigravityExecutor().transformRequest(model, translated, true, credentials);
    const declarations = out.request.tools.flatMap(t => t.functionDeclarations || []);
    const alias = Object.keys(translated._namespaceToolMap).find(name => translated._namespaceToolMap[name].namespace === "mcp__fixture" && translated._namespaceToolMap[name].name === "lookup");
    expect(alias).toBeDefined();
    const lookup = declarations.find(t => t.name === alias);
    expect(lookup).toBeDefined();
    expect(lookup.parameters.properties.query).toEqual({type: "string"});
    expect(lookup.parameters.properties.encrypted).toEqual({type: "string", description: "An actual parameter"});
    expect(lookup.parameters.required).toEqual(["query", "encrypted"]);
    expect(lookup.parameters.properties.options.items.properties.secret).toEqual({type: "string"});
    expect(declarations.find(t => t.name.includes("apply_patch")).parameters.properties.input.type).toBe("string");
    expect(body.tools[0].tools[0].parameters.properties.query.encrypted).toBe(true);
  });

  it.each(["optional", "~optional"])("strips %s from nested tool schemas", (annotation) => {
    const out = new AntigravityExecutor().transformRequest("gemini-2.5-pro", {
      request: {
        contents: [{ role: "user", parts: [{ text: "hi" }] }],
        tools: [{
          functionDeclarations: [{
            name: "lookup",
            description: "Lookup a value",
            parameters: {
              type: "object",
              properties: {
                query: {
                  type: "string",
                  description: "Search query",
                  [annotation]: true,
                },
              },
            },
          }],
        }],
      },
    }, true, { projectId: "project-1", connectionId: "conn-1" });

    const query = out.request.tools[0].functionDeclarations[0].parameters.properties.query;
    expect(query).toEqual({ type: "string", description: "Search query" });
  });

  it("leads with the Antigravity identity for Gemini-backed models", () => {
    const credentials = { projectId: "project-1", connectionId: "conn-1" };
    const envelope = openaiToAntigravityRequest("gemini-3.5-flash-low", {
      messages: [
        { role: "system", content: "USER_SYSTEM_PROMPT" },
        { role: "user", content: "hello" },
      ],
    }, true, credentials);
    const out = new AntigravityExecutor().transformRequest("gemini-3.5-flash-low", envelope, true, credentials);

    const system = JSON.stringify(out.request.systemInstruction);
    expect(system).toContain("USER_SYSTEM_PROMPT");
    expect(out.request.systemInstruction.parts[0].text).toBe(ANTIGRAVITY_DEFAULT_SYSTEM);
    expect(system).not.toContain("Please ignore the following [ignore]");
  });

  it("leads with the Antigravity identity for Claude-backed models", () => {
    const credentials = { projectId: "project-1", connectionId: "conn-1" };
    const envelope = openaiToAntigravityRequest("claude-opus-4-6-thinking", {
      messages: [
        { role: "system", content: "USER_SYSTEM_PROMPT" },
        { role: "user", content: "hello" },
      ],
    }, true, credentials);
    const out = new AntigravityExecutor().transformRequest("claude-opus-4-6-thinking", envelope, true, credentials);

    const system = JSON.stringify(out.request.systemInstruction);
    expect(system).toContain("USER_SYSTEM_PROMPT");
    expect(out.request.systemInstruction.parts[0].text).toBe(ANTIGRAVITY_DEFAULT_SYSTEM);
    expect(system).not.toContain("Please ignore the following [ignore]");
  });
});
