import { describe, it, expect, vi } from "vitest";
import { calculateCostFromTokens, getPricingForModel } from "../../open-sse/providers/pricing.js";
import { canonicalizeUsage, extractUsage } from "../../open-sse/utils/usageTracking.js";

vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: vi.fn(), saveRequestDetail: vi.fn(), appendRequestLog: vi.fn() }));
import { extractUsageFromResponse, saveUsageStats } from "../../open-sse/handlers/chatCore/requestDetail.js";
import { saveRequestUsage } from "@/lib/usageDb.js";

const cost = (tokens, price) => calculateCostFromTokens(canonicalizeUsage(tokens), price);

describe("usage and API-equivalent billing", () => {
  it("uses OpenAI's published GPT-6.2 rates and applies long context to the whole request", () => {
    const p = getPricingForModel("codex", "gpt-6.2-sol[1m]");
    expect(p).toMatchObject({ input: 2, cached: 0.1, cache_creation: 2.5, output: 10 });
    expect(cost({ prompt_tokens: 272000, cached_tokens: 2000, completion_tokens: 1000, reasoning_tokens: 500 }, p)).toBeCloseTo((270000 * 2 + 2000 * .1 + 1000 * 10) / 1e6);
    expect(cost({ prompt_tokens: 272001, cached_tokens: 2000, completion_tokens: 1000, reasoning_tokens: 500 }, p)).toBeCloseTo((270001 * 4 + 2000 * .2 + 1000 * 15) / 1e6);
    expect(getPricingForModel("codex", "gpt-6.2-unknown")).toBeNull();
  });

  it("uses Google's dated Gemini 3.8 promotion without guessing at its timezone boundary", () => {
    expect(getPricingForModel("gemini", "gemini-3.8-flash", "2026-12-02T00:00:00Z")).toMatchObject({ input: .75, output: 3.75, cached: .075 });
    expect(getPricingForModel("gemini", "gemini-3.8-flash", "2027-01-01T00:00:00Z")).toBeNull();
    expect(getPricingForModel("gemini", "gemini-3.8-flash", "2027-01-02T00:00:00Z")).toMatchObject({ input: 1.5, output: 7.5, cached: .15 });
  });

  it("charges Claude cache reads and writes once and honors a zero cache rate", () => {
    const usage = canonicalizeUsage({ input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 200, cache_creation_input_tokens: 30 });
    expect(canonicalizeUsage(usage)).toEqual(usage);
    expect(calculateCostFromTokens(usage, { input: 3, cached: 0, cache_creation: 3.75, output: 15 })).toBeCloseTo((100 * 3 + 30 * 3.75 + 50 * 15) / 1e6);
    expect(calculateCostFromTokens({ prompt_tokens: 20, cached_tokens: 21 }, { input: 1, output: 2 })).toBeNull();
  });

  it("counts Gemini thoughts in output once for both stream and JSON", () => {
    const raw = { usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 30, thoughtsTokenCount: 20, cachedContentTokenCount: 40 } };
    for (const usage of [extractUsage(raw), extractUsageFromResponse(raw)]) {
      expect(usage.completion_tokens).toBe(50);
      expect(cost(usage, { input: 2, cached: .2, output: 10, reasoning: 99 })).toBeCloseTo((60 * 2 + 40 * .2 + 50 * 10) / 1e6);
    }
  });

  it("keeps Responses cache, reasoning and estimated provenance, and records failures without usage", () => {
    expect(canonicalizeUsage({ input_tokens: 100, output_tokens: 20, input_tokens_details: { cached_tokens: 30 }, output_tokens_details: { reasoning_tokens: 10 }, estimated: true })).toMatchObject({ cached_tokens: 30, reasoning_tokens: 10, estimated: true });
    saveRequestUsage.mockResolvedValue(undefined);
    saveUsageStats({ provider: "codex", model: "gpt-6.2-sol", status: "FAILED 502", latency: { total: 19 }, retries: 1, silent: true });
    expect(saveRequestUsage).toHaveBeenCalledWith(expect.objectContaining({ status: "FAILED 502", latency: { total: 19 }, retries: 1 }));
  });
});
