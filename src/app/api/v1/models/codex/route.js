import { buildModelsList } from "../route.js";
import { adaptCodexCatalog } from "@/sse/services/codexModelCatalog.js";
import { extractClientApiKey, getKeyAccessContext, filterModelsListForKey } from "@/sse/services/keyAccess.js";
import { validateApiKey, getCombos } from "@/lib/localDb";
import { getModelInfo } from "@/sse/services/model.js";

export async function GET(request) {
  const key = extractClientApiKey(request);
  if (!key || !(await validateApiKey(key))) return Response.json({ error: "Invalid API key" }, { status: 401 });
  try {
    const version = new URL(request.url).searchParams.get("client_version") || "";
    const available = await buildModelsList(["llm"], { codexClientVersion: version });
    const rows = await filterModelsListForKey(await getKeyAccessContext(request), available);
    const combos = new Set((await getCombos()).map(c => c.name));
    const nativeSlugs = new Map();
    for (const row of rows) {
      if (!row.nativeModel) continue;
      const slug = row.nativeModel.slug;
      const resolved = await getModelInfo(slug);
      // Never send an unqualified slug into a legacy cross-provider combo.
      nativeSlugs.set(row.id, !combos.has(slug) && resolved?.provider === "codex" && resolved.model === slug ? slug : row.id);
    }
    const models = adaptCodexCatalog(rows, row => nativeSlugs.get(row.id), available);
    if (!models.length) return Response.json({ error: "No eligible live Codex models" }, { status: 503 });
    return Response.json({ models }, { headers: { "Cache-Control": "private, no-store" } });
  } catch {
    return Response.json({ error: "Failed to build Codex model catalog" }, { status: 502 });
  }
}
