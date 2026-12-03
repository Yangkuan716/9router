import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const state = vi.hoisted(() => ({ connections: [], combos: [], disabled: {}, keys: {} }));
vi.mock("@/lib/localDb", () => ({
  getProviderConnections: async () => state.connections,
  getCombos: async () => state.combos,
  getComboByName: async name => state.combos.find(c => c.name === name) || null,
  getProviderNodes: async () => [],
  getCustomModels: async () => [],
  getModelAliases: async () => ({}),
  validateApiKey: async key => !!state.keys[key]?.isActive,
}));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: async key => state.keys[key] || null }));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => state.combos }));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => state.disabled }));
const { GET } = await import("../../src/app/api/v1/models/codex/route.js");
const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");
const { adaptCodexCatalog } = await import("../../src/sse/services/codexModelCatalog.js");

const native = slug => ({ slug, display_name: slug, description: "native model", visibility: "list", supported_in_api: true,
  supported_reasoning_levels: [{ effort: "max", description: "maximum" }], default_reasoning_level: "max", shell_type: "unified_exec",
  context_window: 500000, max_context_window: 872000, tool_mode: "code_mode_only", multi_agent_version: "v2",
  priority: 1, support_verbosity: false, truncation_policy: { mode: "tokens", limit: 10000 }, base_instructions: "native instructions" });
const ag = { maxTokens: 1048576, maxOutputTokens: 262144, supportsThinking: true, supportsImages: true };
const fetchMock = vi.fn(async (url, opts) => {
  if (url.includes("/backend-api/codex/models")) return Response.json({ models: opts.headers.Authorization === "Bearer fixture-a" ? [native("gpt-6.1-terra"), native("gpt-6.2-sol")] : [native("gpt-6-future")] });
  if (url.endsWith(":fetchAvailableModels")) return Response.json({ models: {
    "gemini-4-hydrogen-low": ag, "gemini-4-hydrogen-medium": ag, "gemini-4-hydrogen-high": ag, "gemini-4-hydrogen-xhigh": ag,
    "gemini-3.8-flash-tiered": ag, "gemini-4-neon-disabled": ag, "gemini-4-unknown": ag,
  } });
  return Response.json({ data: [] });
});
const request = (key = "fixture-open") => new Request("http://localhost/v1/models/codex?client_version=0.173.0", { headers: key ? { Authorization: `Bearer ${key}` } : {} });
async function catalog(key) { const r = await GET(request(key)); expect(r.status).toBe(200); return (await r.json()).models; }
beforeEach(() => {
  vi.clearAllMocks(); vi.stubGlobal("fetch", fetchMock);
  state.connections = [{ id: "c1", provider: "codex", accessToken: "fixture-a", isActive: true }, { id: "c2", provider: "codex", accessToken: "fixture-b", isActive: true }, { id: "a1", provider: "antigravity", accessToken: "fixture-ag", isActive: true }, { id: "o1", provider: "openai", apiKey: "fixture-paid", isActive: true }];
  state.combos = [{ id: "combo1", name: "gpt-6.1-terra", models: ["cx/gpt-6.1-terra", "ag/gemini-4-hydrogen-high"] }];
  state.disabled = {}; state.keys = { "fixture-open": { isActive: true }, "fixture-restricted": { id: "r", name: "restricted", isActive: true, access: { restricted: true, allow: ["ag/gemini-4-hydrogen"] } } };
});
afterEach(() => vi.unstubAllGlobals());

describe("Codex native catalog", () => {
  it("keeps official metadata, uses a direct identity instead of a colliding combo, and finds new native models", async () => {
    const models = await catalog();
    expect(models.find(m => m.slug === "cx/gpt-6.1-terra")).toEqual({ ...native("gpt-6.1-terra"), slug: "cx/gpt-6.1-terra" });
    expect(models.find(m => m.slug === "gpt-6.2-sol")).toEqual(native("gpt-6.2-sol"));
    expect(models.some(m => m.slug === "gpt-6-future")).toBe(true);
    expect(models.some(m => m.slug === "gpt-6.1-terra")).toBe(false);
    expect(fetchMock.mock.calls.filter(([u]) => u.includes("/backend-api/codex/models"))).toHaveLength(2);
    expect(fetchMock.mock.calls.some(([u]) => u.includes("client_version=0.173.0"))).toBe(true);
    expect(fetchMock.mock.calls.some(([u]) => u.includes("api.openai.com"))).toBe(false);
    state.combos = []; expect((await catalog()).find(m => m.slug === "gpt-6.1-terra")).toEqual(native("gpt-6.1-terra"));
  });
  it("publishes only available effort choices and direct tool mode, without borrowing native GPT capabilities", async () => {
    const models = await catalog(); const hydrogen = models.find(m => m.slug === "ag/gemini-4-hydrogen");
    expect(hydrogen).toMatchObject({ tool_mode: "direct", supports_search_tool: false, apply_patch_tool_type: null, context_window: 1048576 });
    expect(hydrogen.supported_reasoning_levels.map(l => l.effort)).toEqual(["low", "medium", "high", "xhigh"]);
    expect(hydrogen).not.toHaveProperty("multi_agent_version");
    const flash = models.find(m => m.slug === "ag/gemini-3.8-flash");
    expect(flash.supported_reasoning_levels.map(l => l.effort)).toEqual(["low", "medium", "high"]);
    expect(models.filter(m => m.slug.startsWith("ag/")).map(m => m.slug).sort()).toEqual(["ag/gemini-3.8-flash", "ag/gemini-4-hydrogen"]);
    state.disabled = { ag: ["gemini-4-hydrogen-xhigh"] };
    expect((await catalog()).find(m => m.slug === "ag/gemini-4-hydrogen").supported_reasoning_levels.map(l => l.effort)).toEqual(["low", "medium", "high"]);
  });
  it("authenticates before discovery and respects restricted keys without hiding a permitted family", async () => {
    expect((await GET(request(null))).status).toBe(401); expect((await GET(request("wrong"))).status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
    const models = await catalog("fixture-restricted");
    expect(models.map(m => m.slug)).toEqual(["ag/gemini-4-hydrogen"]);
    expect(models[0].supported_reasoning_levels.map(l => l.effort)).toEqual(["low", "medium", "high", "xhigh"]);
  });
  it("keeps enabled models scoped per account and excludes failed live catalogs", async () => {
    state.connections[0].providerSpecificData = { enabledModels: ["gpt-6.2-sol"] };
    const models = await catalog();
    expect(models.map(m => m.slug)).toContain("gpt-6-future");
    expect(models.map(m => m.slug)).not.toContain("cx/gpt-6.1-terra");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("unavailable", { status: 503 })));
    expect((await GET(request())).status).toBe(503);
    state.connections = []; expect((await GET(request())).status).toBe(503);
  });
  it("does not change public model-list response format or expose native model instructions", async () => {
    const rows = await buildModelsList(["llm"]);
    expect(rows.find(m => m.id === "gpt-6.1-terra")).toMatchObject({ owned_by: "combo" });
    expect(rows.every(m => !m.nativeModel)).toBe(true);
    expect(adaptCodexCatalog([], m => m.id)).toEqual([]);
  });
});
