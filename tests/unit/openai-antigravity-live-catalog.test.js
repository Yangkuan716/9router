import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  getProviderConnections: vi.fn(), getCombos: vi.fn(async () => []),
  getCustomModels: vi.fn(async () => []), getModelAliases: vi.fn(async () => ({})),
}));
vi.mock("@/lib/localDb", () => db);
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: vi.fn(async () => ({})) }));
const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");
const { resolveLiveCatalog, normalizeLiveCatalog } = await import("../../src/sse/services/liveModelCatalog.js");
const { buildModelGroups } = await import("../../src/shared/utils/selectableModels.js");
const { getModelInfoCore } = await import("../../open-sse/services/model.js");
const openai = (id, apiKey) => ({ id, provider: "openai", apiKey, isActive: true });
const ag = { id: "ag", provider: "antigravity", accessToken: "ag-token", isActive: true };
const accounts = [openai("a", "a-key"), openai("b", "b-key"), ag];
const fetchMock = vi.fn(async (url, options) => {
  if (url === "https://api.openai.com/v1/models") {
    const token = options.headers.Authorization;
    return token === "Bearer a-key" ? Response.json({ data: [
      {id: "gpt-6-future-a"}, {id: "gpt-realtime-future"}, {id: "gpt-image-future"}, {id: "gpt-4o-transcribe-new"}, {id: "omni-moderation-new"}, {id: "text-embedding-future"}, {id: "unknown-model"},
    ] }) : Response.json({ data: [{id: "gpt-6-future-b"}] });
  }
  if (url.endsWith(":fetchAvailableModels")) return Response.json({ models: {
    "gemini-3.8-flash-tiered": {displayName: "Flash", maxTokens: 1000000, maxOutputTokens: 64000, supportsImages: true, supportsThinking: true},
    "gemini-4-hydrogen-tiered-high": {displayName: "Hydrogen"},
    "gemini-3.1-flash-image": {displayName: "Image", supportsImages: true},
    "internal": {isInternal: true}, "gemini-dead-disabled": {}, "tab_test": {},
  }});
  // Prevent network access to other no-auth providers.
  return Response.json({ data: [] });
});
beforeEach(() => { vi.stubGlobal("fetch", fetchMock); db.getProviderConnections.mockResolvedValue(accounts); });
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe("shared account live catalogs", () => {
  it("publishes newly discovered IDs across accounts and excludes non-chat or unknown kinds", async () => {
    const rows = await buildModelsList(["llm"]);
    const ids = rows.map(m => m.id);
    expect(ids).toEqual(expect.arrayContaining(["openai/gpt-6-future-a", "openai/gpt-6-future-b", "ag/gemini-3.8-flash-tiered", "ag/gemini-4-hydrogen-tiered-high", "ag/gemini-3.8-flash-high"]));
    for (const id of ["openai/gpt-realtime-future", "openai/gpt-image-future", "openai/gpt-4o-transcribe-new", "openai/omni-moderation-new", "openai/text-embedding-future", "openai/unknown-model", "ag/gemini-3.1-flash-image", "ag/internal", "ag/gemini-dead-disabled", "ag/gemini-3.7-flash-high"]) expect(ids).not.toContain(id);
    expect(rows.find(m => m.id === "ag/gemini-3.8-flash-tiered")).toMatchObject({ context_length: 1000000, max_completion_tokens: 64000, capabilities: { vision: true, reasoning: true } });
    expect(rows.find(m => m.id === "openai/gpt-6-future-a")).not.toHaveProperty("context_length");
    expect(await getModelInfoCore("ag/gemini-4-hydrogen-tiered-high", {})).toMatchObject({provider: "antigravity", model: "gemini-4-hydrogen-tiered-high"});
  });
  it("feeds matching kinds to the existing dashboard group builder", async () => {
    const [a, b, g] = await Promise.all(accounts.map(resolveLiveCatalog));
    const groups = buildModelGroups({ connections: accounts, allConnections: accounts, liveModels: { openai: [...a.models, ...b.models], antigravity: g.models } });
    expect(groups.openai.models.map(m => m.id)).toEqual(expect.arrayContaining(["gpt-6-future-a", "gpt-6-future-b"]));
    expect(groups.openai.models.map(m => m.id)).not.toContain("gpt-image-future");
    expect(groups.antigravity.models.map(m => m.id)).not.toContain("gemini-3.1-flash-image");
    expect(g.models.find(m => m.id === "gemini-4-hydrogen-tiered-high").isVL).toBeUndefined();
  });
  it("keeps an independent successful account when another query fails", async () => {
    const original = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (url, options) => {
      if (options?.headers?.Authorization === "Bearer a-key") throw new Error("unreachable");
      return original(url, options);
    });
    try {
      const failed = await resolveLiveCatalog(accounts[0]);
      expect(failed.error).toBeTruthy();
      const rows = await buildModelsList(["llm"]);
      expect(rows.some(m => m.id === "openai/gpt-6-future-b")).toBe(true);
    } finally { fetchMock.mockImplementation(original); }
  });
  it("does not manufacture live aliases without the target or mislabel unknown types", () => {
    const models = normalizeLiveCatalog("antigravity", [{id: "gemini-4-future", kind: "audio"}]);
    expect(models).toHaveLength(1);
    expect(models[0].kind).toBe("unknown");
  });
});
