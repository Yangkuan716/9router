import codexProvider from "open-sse/providers/registry/codex.js";
import { getModelMeta, getModelUpstreamId } from "open-sse/config/providerModels.js";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";

// Share the account discovery endpoint with the dashboard; only the native
// catalog consumer needs the full ModelInfo payload and actual client version.
export function fetchCodexModels(token, clientVersion = codexProvider.transport.cliVersion) {
  const version = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(clientVersion) ? clientVersion : codexProvider.transport.cliVersion;
  return fetch(`https://chatgpt.com/backend-api/codex/models?client_version=${encodeURIComponent(version)}`, {
    method: "GET", headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: `Bearer ${token}`, originator: "codex_cli_rs" },
    cache: "no-store", signal: AbortSignal.timeout(8000),
  });
}

export async function resolveCodexNativeModels(connection, clientVersion) {
  if (!connection.accessToken) return null;
  try {
    const response = await fetchCodexModels(connection.accessToken, clientVersion);
    if (!response.ok) return null;
    const data = await response.json();
    if (!Array.isArray(data.models)) return null;
    return { models: data.models.filter(m => typeof m?.slug === "string" && m.slug && Array.isArray(m.supported_reasoning_levels)).map(m => ({
      id: m.slug, name: m.display_name || m.slug, kind: "llm", contextLength: m.context_window,
      thinking_levels: m.supported_reasoning_levels.map(l => l.effort), nativeModel: m,
    })) };
  } catch { return null; }
}

// Codex model metadata is a client contract, not an OpenAI /models response.
// Reuse upstream metadata intact for native models. Never borrow GPT prompts,
// Code Mode, auto-review or other provider-specific features for Gemini.
export function adaptCodexCatalog(rows, nativeSlug, availableRows = rows) {
  const agIds = new Set(availableRows.filter(m => m.owned_by === "ag").map(m => m.id.slice(3)));
  const models = [];
  for (const row of rows) {
    if (row.nativeModel) {
      models.push({ ...row.nativeModel, slug: nativeSlug(row) });
      continue;
    }
    if (row.owned_by !== "ag" || !row.id.startsWith("ag/") || !Number.isFinite(row.context_length)) continue;
    const id = row.id.slice(3);
    // Publish verified family aliases rather than duplicate per-effort entries.
    // Unknown capability declarations remain in /v1/models, not this picker.
    if (!getModelMeta("ag", id) || !row.capabilities?.reasoning || /-(?:tiered|low|medium|high|xhigh|max)$/.test(id)) continue;
    const levels = (row.thinking_levels || getThinkingLevels("antigravity", id) || []).filter(level => {
      if (!["low", "medium", "high", "xhigh", "max"].includes(level)) return false;
      const target = getModelUpstreamId("ag", id, { reasoning: { effort: level } });
      const match = target.match(/^(.*)\(([^()]+)\)$/);
      return match && match[2] === level && agIds.has(match[1]);
    });
    if (!levels.length) continue;
    models.push({
      slug: row.id, display_name: getModelMeta("ag", id).name || id, description: "Antigravity via 9Router",
      supported_reasoning_levels: levels.map(effort => ({ effort, description: effort })),
      default_reasoning_level: levels.includes("high") ? "high" : levels[0],
      shell_type: "unified_exec", visibility: "list", supported_in_api: true, priority: 100,
      tool_mode: "direct", supports_search_tool: false, apply_patch_tool_type: null,
      experimental_supported_tools: [], additional_speed_tiers: [], service_tiers: [],
      supports_experimental_context: false, supports_image_detail_original: false,
      include_skills_usage_instructions: false, include_plugin_usage_instructions: false, include_apps_usage_instructions: false,
      node_repl_disabled: true, use_responses_lite: false,
      support_verbosity: false, default_reasoning_summary: "none", supports_reasoning_effort_updates: false,
      context_window: row.context_length, max_context_window: row.context_length,
      effective_context_window_percent: 95, truncation_policy: { mode: "tokens", limit: 10000 },
      input_modalities: row.capabilities.vision === true ? ["text", "image"] : ["text"],
      base_instructions: "You are a coding assistant. Use the provided tools to complete the user's task. Follow applicable project instructions, verify results, and report actual outcomes. Invoke tools through structured tool calls, not textual pseudo-calls.",
    });
  }
  return models;
}
