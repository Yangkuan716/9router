import { getModelsByProviderId } from "open-sse/config/providerModels.js";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";
import { ANTIGRAVITY_IDE_BASE_URL, ANTIGRAVITY_IDE_USER_AGENT, ANTIGRAVITY_IDE_VERSION } from "open-sse/providers/shared.js";

// The upstream account catalog owns model availability. Local metadata is only
// an optional hint for a known model, never a requirement for dispatch.
const kinds = new Set(["llm", "image", "embedding", "tts", "stt", "imageToText", "video", "unknown"]);
function modelKind(id, model, known) {
  const declared = model.kind || model.type || known?.kind || known?.type;
  if (kinds.has(declared)) return declared;
  if (declared === "chat" || declared === "language") return "llm";
  if (declared) return "unknown";
  if (/embed/i.test(id)) return "embedding";
  if (/transcrib|whisper/i.test(id)) return "stt";
  if (/tts|speech/i.test(id)) return "tts";
  if (/image|imagen|dall-?e/i.test(id)) return "image";
  if (/realtime|(?:^|-)live(?:-|$)|audio|moderation/i.test(id)) return "unknown";
  if (known || /^(?:gpt-[0-9]|o[0-9]|chatgpt-|chat-latest$|gemini-|claude-|gpt-oss-)/i.test(id)) return "llm";
  return "unknown";
}

export function normalizeLiveCatalog(provider, rows) {
  const registry = getModelsByProviderId(provider);
  const knownById = new Map(registry.map(m => [m.id, m]));
  const models = new Map();
  for (const row of rows) {
    if (typeof row?.id !== "string" || !row.id.trim() || models.has(row.id)) continue;
    const id = row.id;
    const known = knownById.get(id);
    const kind = modelKind(id, row, known);
    const caps = known && kind === "llm" ? getCapabilitiesForModel(provider, id) : {};
    const levels = row.thinking_levels ?? (known ? getThinkingLevels(provider, id) : undefined);
    models.set(id, {
      ...row,
      id, name: row.name || known?.name || id, kind,
      contextLength: row.contextLength ?? caps.contextWindow,
      maxOutputTokens: row.maxOutputTokens ?? caps.maxOutput,
      isVL: row.isVL ?? caps.vision,
      isReasoning: row.isReasoning ?? caps.reasoning,
      ...(Array.isArray(levels) && levels.length ? { thinking_levels: levels } : {}),
    });
  }
  // Publish only legacy aliases whose actual upstream target is present. Keep
  // explicit user aliases and custom models in their existing owner layers.
  for (const known of registry) {
    const upstream = known.upstreamModelId?.replace(/\([^()]+\)\s*$/, "");
    if (!upstream || models.has(known.id) || !models.has(upstream)) continue;
    models.set(known.id, { ...models.get(upstream), id: known.id, name: known.name || known.id, upstreamModelId: known.upstreamModelId });
  }
  return [...models.values()];
}

export async function resolveLiveCatalog(connection) {
  const { provider, apiKey, accessToken } = connection;
  const isAG = provider === "antigravity";
  if (!isAG && provider !== "openai") return null;
  const token = isAG ? accessToken : apiKey;
  if (!token) return { error: "No valid token found", status: 401 };
  const url = isAG ? `${ANTIGRAVITY_IDE_BASE_URL}/v1internal:fetchAvailableModels` : "https://api.openai.com/v1/models";
  try {
    const response = await fetch(url, {
      method: isAG ? "POST" : "GET",
      headers: {
        "Content-Type": "application/json", Authorization: `Bearer ${token}`,
        ...(isAG ? { "User-Agent": ANTIGRAVITY_IDE_USER_AGENT, "X-Client-Name": "antigravity", "X-Client-Version": ANTIGRAVITY_IDE_VERSION } : {}),
      },
      ...(isAG ? { body: "{}" } : {}),
      cache: "no-store", signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return { error: `Failed to fetch models: ${response.status}`, status: response.status };
    const data = await response.json();
    const raw = isAG
      ? Object.entries(data?.models || {}).filter(([id, info]) => !info?.isInternal && !id.includes("-disabled") && !id.startsWith("tab_")).map(([id, info]) => ({
          id, name: info?.displayName || id, kind: info?.kind || info?.type,
          contextLength: info?.maxTokens, maxOutputTokens: info?.maxOutputTokens,
          isVL: info?.supportsImages, isReasoning: info?.supportsThinking,
        }))
      : Array.isArray(data) ? data : data?.data || data?.models || data?.results;
    if (!Array.isArray(raw)) return { error: "Invalid upstream model catalog", status: 502 };
    const models = normalizeLiveCatalog(provider, raw);
    return { models };
  } catch {
    return { error: "Failed to fetch models", status: 502 };
  }
}
