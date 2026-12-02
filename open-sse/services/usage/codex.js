/**
 * Codex (OpenAI) usage handler
 */

import { proxyAwareFetch } from "../../utils/proxyFetch.js";
import { U, parseResetTime, toFiniteNumber } from "./shared.js";

// Codex (OpenAI) API config
const CODEX_CONFIG = {
  usageUrl: U("codex").url,
  resetCreditsUrl: U("codex").resetCreditsUrl,
  resetCreditsConsumeUrl: U("codex").resetCreditsConsumeUrl,
};

function toIsoDate(value) {
  if (!value) return null;
  const date = value instanceof Date
    ? value
    : new Date(typeof value === "number" && value < 1e12 ? value * 1000 : value);
  const time = date.getTime();
  return Number.isFinite(time) ? date.toISOString() : null;
}

function errorMessage(value, fallback) {
  if (!value) return fallback;
  if (typeof value === "string") return value;
  if (typeof value.message === "string") return value.message;
  return JSON.stringify(value);
}

export function getCodexAccountId(providerSpecificData) {
  const id = providerSpecificData?.workspaceId || providerSpecificData?.chatgptAccountId || providerSpecificData?.accountId;
  return typeof id === "string" && id.trim() ? id : null;
}

function codexUsageHeaders(accessToken, providerSpecificData) {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
    "OpenAI-Beta": "codex-1",
    originator: "codex_cli_rs",
  };
  const accountId = getCodexAccountId(providerSpecificData);
  if (accountId) headers["ChatGPT-Account-ID"] = accountId;
  return headers;
}

function getCodexRateLimitBody(snapshot) {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return null;
  return snapshot.rate_limit && typeof snapshot.rate_limit === "object"
    ? snapshot.rate_limit
    : snapshot;
}

function formatCodexWindow(window) {
  const used = Math.max(0, Math.min(100, toFiniteNumber(window?.used_percent ?? window?.percent_used, 0)));
  return {
    used,
    total: 100,
    remaining: Math.max(0, 100 - used),
    resetAt: parseResetTime(window?.reset_at ?? window?.resets_at ?? window?.resetAt ?? null),
    unlimited: false,
  };
}

function appendCodexQuotaWindows(quotas, prefix, snapshot) {
  const rateLimit = getCodexRateLimitBody(snapshot);
  if (!rateLimit) return false;

  const primary = rateLimit.primary_window || rateLimit.primary || snapshot.primary_window || snapshot.primary;
  const secondary = rateLimit.secondary_window || rateLimit.secondary || snapshot.secondary_window || snapshot.secondary;
  let added = false;

  if (primary) {
    quotas[prefix ? `${prefix}_session` : "session"] = formatCodexWindow(primary);
    added = true;
  }
  if (secondary) {
    quotas[prefix ? `${prefix}_weekly` : "weekly"] = formatCodexWindow(secondary);
    added = true;
  }

  return added;
}

function getCodexReviewRateLimit(data) {
  if (data.code_review_rate_limit || data.review_rate_limit) {
    return data.code_review_rate_limit || data.review_rate_limit;
  }

  const byLimitId = data.rate_limits_by_limit_id;
  if (byLimitId && typeof byLimitId === "object" && !Array.isArray(byLimitId)) {
    return byLimitId.code_review || byLimitId.codex_review || byLimitId.review || null;
  }

  const additional = Array.isArray(data.additional_rate_limits) ? data.additional_rate_limits : [];
  return additional.find((entry) => {
    const id = String(entry?.limit_name || entry?.metered_feature || entry?.id || "").toLowerCase();
    return id === "code_review" || id === "codex_review" || id === "review" || id.includes("review");
  }) || null;
}

function getCodexSparkRateLimit(data) {
  if (data.spark_rate_limit || data.gpt_5_3_codex_spark_rate_limit) {
    return data.spark_rate_limit || data.gpt_5_3_codex_spark_rate_limit;
  }

  const byLimitId = data.rate_limits_by_limit_id;
  if (byLimitId && typeof byLimitId === "object" && !Array.isArray(byLimitId)) {
    return byLimitId["gpt-5.3-codex-spark"] || byLimitId.gpt_5_3_codex_spark || byLimitId.spark || null;
  }

  const additional = Array.isArray(data.additional_rate_limits) ? data.additional_rate_limits : [];
  return additional.find((entry) => {
    const id = String(entry?.limit_name || entry?.metered_feature || entry?.id || "").toLowerCase();
    return id.includes("spark") || id.includes("5.3-codex-spark");
  }) || null;
}

function fetchCodexUsage(accessToken, proxyOptions, providerSpecificData, signal) {
  return proxyAwareFetch(CODEX_CONFIG.usageUrl, {
    method: "GET",
    headers: codexUsageHeaders(accessToken, providerSpecificData),
    signal,
  }, proxyOptions);
}

function isQuotaAvailable(snapshot) {
  const limit = getCodexRateLimitBody(snapshot);
  if (limit?.allowed !== true || limit.limit_reached !== false) return false;
  if (!Object.hasOwn(limit, "primary_window") || !Object.hasOwn(limit, "secondary_window")) return false;
  const windows = [limit.primary_window, limit.secondary_window].filter(window => window !== null);
  return windows.length > 0 && windows.every(window => {
    const used = window?.used_percent;
    return typeof used === "number" && Number.isFinite(used) && used >= 0 && used < 100;
  });
}

export async function getCodexQuotaAvailability(accessToken, proxyOptions, providerSpecificData, signal) {
  const accountId = getCodexAccountId(providerSpecificData);
  if (!accountId || !accessToken) return null;
  const response = await fetchCodexUsage(accessToken, proxyOptions, providerSpecificData, signal);
  if (response.status === 401) return { unauthorized: true };
  if (!response.ok) return null;
  const data = await response.json();
  if (!data || typeof data !== "object" || (data.account_id != null && data.account_id !== accountId)) return null;
  const additional = Array.isArray(data.additional_rate_limits) ? data.additional_rate_limits : [];
  const review = additional.find(entry => ["code_review", "codex_review"].includes(entry?.limit_name));
  const spark = additional.find(entry => entry?.limit_name === "gpt-5.3-codex-spark");
  return {
    normal: isQuotaAvailable(data.rate_limit),
    review: isQuotaAvailable(data.code_review_rate_limit ?? data.rate_limits_by_limit_id?.code_review ?? review),
    spark: isQuotaAvailable(data.spark_rate_limit ?? data.rate_limits_by_limit_id?.["gpt-5.3-codex-spark"] ?? spark),
  };
}

export async function getCodexUsage(accessToken, proxyOptions = null, providerSpecificData = null) {
  try {
    const response = await fetchCodexUsage(accessToken, proxyOptions, providerSpecificData, AbortSignal.timeout(8_000));

    if (!response.ok) {
      return { message: `Codex connected. Usage API temporarily unavailable (${response.status}).` };
    }

    const data = await response.json();
    const normalRateLimit = data.rate_limit || data.rate_limits || data.rate_limits_by_limit_id?.codex || {};
    const reviewRateLimit = getCodexReviewRateLimit(data);
    const sparkRateLimit = getCodexSparkRateLimit(data);
    const availableResetCredits = Math.max(0, toFiniteNumber(data.rate_limit_reset_credits?.available_count, 0));
    const quotas = {};

    appendCodexQuotaWindows(quotas, "", normalRateLimit);
    appendCodexQuotaWindows(quotas, "review", reviewRateLimit);
    appendCodexQuotaWindows(quotas, "spark", sparkRateLimit);

    return {
      plan: data.plan_type || data.summary?.plan || "unknown",
      limitReached: getCodexRateLimitBody(normalRateLimit)?.limit_reached || false,
      reviewLimitReached: getCodexRateLimitBody(reviewRateLimit)?.limit_reached || false,
      sparkLimitReached: getCodexRateLimitBody(sparkRateLimit)?.limit_reached || false,
      resetCredits: { availableCount: availableResetCredits },
      quotas,
    };
  } catch (error) {
    throw new Error(`Failed to fetch Codex usage: ${error.message}`);
  }
}

export async function getCodexRateLimitResetCredits(accessToken, proxyOptions = null, providerSpecificData = null) {
  if (!accessToken) {
    throw new Error("No Codex access token available. Please re-authorize the connection.");
  }

  const response = await proxyAwareFetch(CODEX_CONFIG.resetCreditsUrl, {
    method: "GET",
    headers: codexUsageHeaders(accessToken, providerSpecificData),
    signal: AbortSignal.timeout(8_000),
  }, proxyOptions);

  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok) {
    const message = errorMessage(data?.message || data?.error || data?.detail, `Codex reset credits API unavailable (${response.status}).`);
    throw Object.assign(new Error(message), { status: response.status });
  }

  const credits = Array.isArray(data?.credits) ? data.credits : [];
  return {
    availableCount: Math.max(0, toFiniteNumber(data?.available_count ?? data?.availableCount, 0)),
    credits: credits.map((credit) => {
      const expiry = Object.hasOwn(credit ?? {}, "expires_at") ? credit.expires_at : credit?.expiresAt;
      return {
        id: typeof credit?.id === "string" ? credit.id : null,
        resetType: credit?.reset_type ?? null,
        status: credit?.status ?? "unknown",
        grantedAt: toIsoDate(credit?.granted_at ?? credit?.grantedAt),
        // Unknown expiry cannot be used as proof that a credit is valid.
        expiresAt: expiry === null ? null : toIsoDate(expiry) ?? undefined,
      };
    }),
  };
}

export function selectCodexResetCredit(credits, now = Date.now()) {
  return credits.filter(credit => credit.id && credit.status === "available" && credit.resetType === "codex_rate_limits"
    && (credit.expiresAt === null || Date.parse(credit.expiresAt) > now))
    .sort((a, b) => (Date.parse(a.expiresAt) || Infinity) - (Date.parse(b.expiresAt) || Infinity)
      || a.id.localeCompare(b.id))[0] ?? null;
}

export async function consumeCodexRateLimitResetCredit(accessToken, redeemRequestId, creditId, proxyOptions, providerSpecificData) {
  if (!accessToken || !getCodexAccountId(providerSpecificData) || !redeemRequestId || !creditId) {
    throw new Error("A Codex account, access token, credit ID and redeem request ID are required.");
  }

  const response = await proxyAwareFetch(CODEX_CONFIG.resetCreditsConsumeUrl, {
    method: "POST",
    headers: { ...codexUsageHeaders(accessToken, providerSpecificData), "Content-Type": "application/json" },
    body: JSON.stringify({ redeem_request_id: redeemRequestId, credit_id: creditId }),
    signal: AbortSignal.timeout(20_000),
    redirect: "error",
    noReplay: true,
  }, { ...proxyOptions, strictProxy: true });

  const data = await response.json().catch(() => null);
  return {
    status: response.status,
    code: data?.code ?? null,
    windowsReset: Number.isSafeInteger(data?.windows_reset) ? data.windows_reset : 0,
    creditId: data?.credit?.id ?? null,
  };
}
