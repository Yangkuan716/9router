import { afterEach, describe, expect, it, vi } from "vitest";
import { BaseExecutor } from "../../open-sse/executors/base.js";
import { CodexExecutor } from "../../open-sse/executors/codex.js";
import { handleComboChat } from "../../open-sse/services/combo.js";
import { markExecutionNotStarted, markExecutionNotReplayable } from "../../open-sse/utils/replaySafety.js";
import { createStreamController } from "../../open-sse/utils/streamHandler.js";

const enc = new TextEncoder();
const event = (name, data) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
const created = event("response.created", { type: "response.created" });
const overloaded = event("error", { error: { code: "server_is_overloaded", message: "server_is_overloaded" } });
const reply = (text) => new Response(text, { headers: { "content-type": "text/event-stream" } });
const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
afterEach(() => vi.restoreAllMocks());

describe("stream startup safety", () => {
  it("releases the first event immediately and preserves coalesced later failures", async () => {
    const body = new ReadableStream({ start(controller) { controller.enqueue(enc.encode(created + overloaded)); } });
    const peek = await new CodexExecutor()._peekSseTransientError(new Response(body));
    expect(peek.matched).toBeNull();
    const reader = peek.replacementBody.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(created + overloaded);
    await reader.cancel();
  });

  it.each([false, true])("ignores non-data startup frames before overload (split=%s)", async (split) => {
    const heartbeat = ": keep-alive\r\n\r\nid: 3\n\nretry: 1000\n\n";
    const chunks = split ? [heartbeat.slice(0, 15), heartbeat.slice(15), overloaded] : [heartbeat + overloaded];
    const body = new ReadableStream({ start(controller) {
      for (const chunk of chunks) controller.enqueue(enc.encode(chunk));
      controller.close();
    } });
    const executor = new CodexExecutor();
    const send = vi.spyOn(BaseExecutor.prototype, "execute").mockResolvedValue({ response: new Response(body) });
    const result = await executor.execute({ body: {}, signal: new AbortController().signal, log });
    expect(result.response.status).toBe(503);
    expect(result.replaySafe).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("preserves heartbeat bytes and never replays after the first data event", async () => {
    const text = ": keep-alive\n\n" + created + overloaded;
    const peek = await new CodexExecutor()._peekSseTransientError(reply(text));
    expect(peek.matched).toBeNull();
    expect(await new Response(peek.replacementBody).text()).toBe(text);
  });

  it("does not confuse normal content with a retryable error", async () => {
    const text = event("response.output_text.delta", { type: "response.output_text.delta", delta: "server_is_overloaded" });
    const peek = await new CodexExecutor()._peekSseTransientError(reply(text));
    expect(peek.matched).toBeNull();
    expect(await new Response(peek.replacementBody).text()).toBe(text);
  });

  it("delegates explicit first-frame overloads without retrying the same account", async () => {
    const executor = new CodexExecutor();
    executor.config = { ...executor.config, retry: { 503: { attempts: 1, delayMs: 0 } } };
    const send = vi.spyOn(BaseExecutor.prototype, "execute").mockImplementation(async () => ({ response: reply(overloaded) }));
    const result = await executor.execute({ body: {}, signal: new AbortController().signal, log });
    expect(send).toHaveBeenCalledTimes(1);
    expect(result.response.status).toBe(503);
    expect(result.replaySafe).toBe(true);
  });

  it("does not retry after a created event even if an overload follows", async () => {
    const executor = new CodexExecutor();
    const send = vi.spyOn(BaseExecutor.prototype, "execute").mockResolvedValue({ response: reply(created + overloaded) });
    const result = await executor.execute({ body: {}, signal: new AbortController().signal, log });
    expect(send).toHaveBeenCalledTimes(1);
    expect(await result.response.text()).toBe(created + overloaded);
  });

  it("propagates cancellation while waiting for the first frame", async () => {
    let cancelled = false;
    const controller = new AbortController();
    const body = new ReadableStream({ cancel() { cancelled = true; } });
    const pending = new CodexExecutor()._peekSseTransientError(new Response(body), controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(cancelled).toBe(true);
  });

  it("passes a request abort through immediately", () => {
    const client = new AbortController();
    const controller = createStreamController({ signal: client.signal });
    client.abort();
    expect(controller.signal.aborted).toBe(true);
  });
});

describe("combo replay safety", () => {
  const run = (handleSingleModel) => handleComboChat({ body: {}, models: ["a/one", "b/two"], handleSingleModel, log, comboStrategy: "fallback", autoSwitch: false });

  it("returns an unknown 503 without calling another model", async () => {
    const first = new Response("unknown", { status: 503 });
    const handler = vi.fn(async () => first);
    expect(await run(handler)).toBe(first);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("does not replay a protected response through a custom provider alias", async () => {
    const result = markExecutionNotReplayable(new Response("unknown", { status: 503 }));
    const handler = vi.fn(async () => result);
    expect(await run(handler)).toBe(result);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("retains configured fallback for an explicitly rejected startup", async () => {
    const handler = vi.fn().mockResolvedValueOnce(markExecutionNotStarted(new Response('{"error":{"message":"capacity"}}', { status: 503 })))
      .mockResolvedValueOnce(new Response("ok"));
    expect((await run(handler)).status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(2);
  });
});
