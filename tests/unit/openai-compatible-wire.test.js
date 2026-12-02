import { describe, expect, it } from "vitest";
import { BaseExecutor } from "../../open-sse/executors/base.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";
import { translateRequest } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const node = "openai-compatible-responses-fixture";
const model = "gpt-5.6-sol";

describe("OpenAI native and compatible wire boundaries", () => {
  it("uses the official endpoint and API-key auth via the existing compatible node", () => {
    const credentials = { apiKey: "fixture", providerSpecificData: { baseUrl: "https://api.openai.com/v1", apiType: "responses" } };
    const executor = new DefaultExecutor(node);
    expect(executor.buildUrl(model, true, 0, credentials)).toBe("https://api.openai.com/v1/responses");
    expect(executor.buildHeaders(credentials).Authorization).toBe("Bearer fixture");
  });

  it.each(["https://example.test/v1", "https://example.test/v1/", "https://example.test/v1/responses/", "https://example.test/v1/chat/completions"])(
    "normalizes a compatible base URL %s against its selected API", (baseUrl) => {
      for (const Executor of [BaseExecutor, DefaultExecutor]) {
        const ex = new Executor(node);
        for (const [apiType, path] of [["chat", "/chat/completions"], ["responses", "/responses"]]) {
          expect(ex.buildUrl(model, true, 0, { providerSpecificData: { baseUrl, apiType } })).toBe(`https://example.test/v1${path}`);
        }
      }
    }
  );

  it("retains query parameters when a compatible endpoint is already present", () => {
    const credentials = { providerSpecificData: { baseUrl: "https://example.test/v1/responses/?version=1", apiType: "responses" } };
    expect(new DefaultExecutor(node).buildUrl(model, true, 0, credentials)).toBe("https://example.test/v1/responses?version=1");
  });

  it("keeps native Responses options, input and explicit reasoning, including none and max", () => {
    for (const effort of ["none", "max"]) {
      const body = { model, input: [{ role: "user", content: "hi" }], reasoning: { effort, summary: "detailed" }, store: true, prompt_cache_key: "session" };
      const out = translateRequest(FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI_RESPONSES, model, structuredClone(body), true, {}, node);
      expect(out).toEqual(body);
    }
  });

  it("uses nested reasoning for a compatible Responses node and preserves its other options", () => {
    const out = translateRequest(FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI_RESPONSES, model,
      { input: "hi", reasoning: { effort: "high", summary: "detailed" } }, true, {}, node);
    expect(out.reasoning).toEqual({ effort: "high", summary: "detailed" });
    expect(out.reasoning_effort).toBeUndefined();
  });

  it("does not discard effort for a custom model absent from the local catalog", () => {
    const out = translateRequest(FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI_RESPONSES, "private-model",
      { input: "hi", reasoning: { effort: "max", summary: "detailed" } }, true, {}, node);
    expect(out.reasoning).toEqual({ effort: "max", summary: "detailed" });
  });

  it("retains a native Chat developer message and strict json_schema", () => {
    const body = { model, messages: [{ role: "developer", content: "rules" }, { role: "user", content: "hi" }],
      response_format: { type: "json_schema", json_schema: { name: "test", strict: true, schema: { type: "object", properties: {} } } } };
    const translated = translateRequest(FORMATS.OPENAI, FORMATS.OPENAI, model, structuredClone(body), true, {}, "openai");
    expect(translated.messages[0].role).toBe("developer");
    const out = new DefaultExecutor("openai").transformRequest(model, structuredClone(body), true, {});
    expect(out.response_format).toEqual(body.response_format);
    expect(out.messages).toEqual(body.messages);
  });

  it.each([false, true])("requests official usage when OpenAI streams (client stream=%s)", (stream) => {
    const body = { messages: [{ role: "user", content: "hello" }], stream,
      stream_options: { include_usage: false } };
    const original = structuredClone(body);
    const out = new DefaultExecutor("openai").transformRequest(model, body, true, {});
    expect(out).toEqual({ ...body, stream: true, stream_options: { include_usage: true } });
    expect(body).toEqual(original);
  });

  it("adds usage options when absent, without leaking them to Responses or unrelated providers", () => {
    const body = { messages: [], stream: false };
    expect(new DefaultExecutor("openai").transformRequest(model, body, true, {}))
      .toEqual({ ...body, stream: true, stream_options: { include_usage: true } });
    expect(new DefaultExecutor("openai").transformRequest(model, body, false, {}).stream_options).toBeUndefined();
    for (const provider of [node, "openai-compatible-chat-fixture", "nvidia"]) {
      expect(new DefaultExecutor(provider).transformRequest(model, { stream: true }, true, {})
        .stream_options).toBeUndefined();
    }
  });
});
