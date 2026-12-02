import { getProviderConnectionById, updateProviderConnection } from "@/lib/localDb";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import codex from "open-sse/providers/registry/codex.js";
import { getModelLockKey, MODEL_LOCK_ALL, MODEL_LOCK_PREFIX } from "open-sse/services/accountFallback.js";
import { getCodexAccountId, getCodexQuotaAvailability } from "open-sse/services/usage/codex.js";
import { codexAccountData } from "./codexAccount.js";
import { checkAndRefreshToken } from "./tokenRefresh.js";
import * as log from "../utils/logger.js";

const PROOF_PREFIX = "codexQuotaLock:";
export const CODEX_QUOTA_RECHECK_INTERVAL_MS = 30_000;
const PROBE_TIMEOUT_MS = 3_000;
const { probes, nextProbeAt } = globalThis.__9routerCodexQuotaState ??= {
  probes: new Map(), nextProbeAt: new Map(),
};

function accountOf(connection) {
  return getCodexAccountId(codexAccountData(connection));
}

function quotaPoolForModel(model) {
  const entry = codex.models.find(candidate => candidate.id === model);
  if (!entry || (entry.kind && entry.kind !== "chat") ||
    ["gpt-reserve", "gpt-daybreak-blue-latest"].includes(entry.id)) return null;
  return entry.quotaFamily || "normal";
}

export function codexQuotaLockPatch(connection, model, evidence, until, errorAt) {
  const accountId = accountOf(connection);
  const pool = quotaPoolForModel(model);
  const modelLockKey = getModelLockKey(model);
  const proof = accountId && pool && evidence?.accountId === accountId
    && (evidence.pool == null || evidence.pool === pool)
    ? { id: crypto.randomUUID(), accountId, pool, until, errorAt, recordedAt: Date.now() }
    : null;
  return { [PROOF_PREFIX + modelLockKey]: proof };
}

function activeProofs(connection) {
  const accountId = accountOf(connection);
  return Object.entries(connection).filter(([key, proof]) => {
    if (!key.startsWith(PROOF_PREFIX) || !accountId || proof?.accountId !== accountId) return false;
    const lockKey = key.slice(PROOF_PREFIX.length);
    return proof.until === connection[lockKey] && Date.parse(proof.until) > Date.now();
  });
}

export function hasCodexQuotaProof(connection, model) {
  const keys = [getModelLockKey(model), MODEL_LOCK_ALL].filter(key => Date.parse(connection[key]) > Date.now());
  const proofs = new Set(activeProofs(connection).map(([key]) => key.slice(PROOF_PREFIX.length)));
  return keys.length > 0 && keys.every(key => proofs.has(key));
}

function recoveryPatch(current, accountId, snapshot, observation) {
  if (!current.isActive || current.provider !== "codex" || accountOf(current) !== accountId) return null;
  const patch = {};
  let lastErrorRecovered = false;
  for (const [key, proof] of snapshot) {
    const lockKey = key.slice(PROOF_PREFIX.length);
    if (current[key]?.id !== proof.id || current[lockKey] !== proof.until ||
      proof.recordedAt >= observation.startedAt || observation.quota?.[proof.pool] !== true) continue;
    patch[lockKey] = null;
    patch[key] = null;
    lastErrorRecovered ||= proof.errorAt === current.lastErrorAt;
  }
  if (Object.keys(patch).length === 0) return null;
  const otherLocks = Object.keys(current).some(key => key.startsWith(MODEL_LOCK_PREFIX)
    && Date.parse(current[key]) > Date.now() && !Object.hasOwn(patch, key));
  if (lastErrorRecovered && !otherLocks && current.testStatus === "unavailable") {
    Object.assign(patch, { testStatus: "active", lastError: null, errorCode: null, lastErrorAt: null, backoffLevel: 0 });
  }
  return patch;
}

async function query(connection, accountId, signal) {
  const latest = await getProviderConnectionById(connection.id);
  if (!latest?.isActive || latest.provider !== "codex" || accountOf(latest) !== accountId) return null;
  const proxy = await resolveConnectionProxyConfig(latest.providerSpecificData);
  let credentials = latest;
  const refresh = async (force = false) => {
    if (!signal.aborted && credentials.authType === "oauth" && credentials.refreshToken) {
      credentials = await checkAndRefreshToken("codex", credentials, { force });
    }
  };
  const read = () => {
    if (accountOf(credentials) !== accountId || signal.aborted) return null;
    return getCodexQuotaAvailability(credentials.accessToken, proxy, codexAccountData(credentials), signal);
  };
  await refresh();
  let quota = await read();
  if (quota?.unauthorized) {
    const previousToken = credentials.accessToken;
    await refresh(true);
    if (credentials.accessToken === previousToken) return null;
    quota = await read();
  }
  return quota;
}

async function getObservation(connection, accountId, afterReset) {
  const inFlight = probes.get(accountId);
  if (inFlight && !afterReset) return inFlight.result;
  if (inFlight) await inFlight.result;
  const replacement = probes.get(accountId);
  // A timed-out observation may still own an OAuth rotation. Do not start
  // another operation until the old one has actually settled.
  if (replacement) return replacement === inFlight ? null : replacement.result;
  if (!afterReset && (nextProbeAt.get(accountId) ?? 0) > Date.now()) return null;

  const startedAt = Date.now();
  const signal = AbortSignal.timeout(PROBE_TIMEOUT_MS);
  nextProbeAt.set(accountId, startedAt + CODEX_QUOTA_RECHECK_INTERVAL_MS);
  const timeout = new Promise(resolve => signal.addEventListener("abort", () => resolve(null), { once: true }));
  const operation = query(connection, accountId, signal).catch(error => {
    log.debug("CODEX_QUOTA", `Quota check failed: ${error.name}`);
    return null;
  });
  const probe = {
    operation,
    result: Promise.race([operation, timeout]).then(quota => ({ quota, startedAt })),
  };
  probes.set(accountId, probe);
  operation.then(() => {
    if (probes.get(accountId) === probe) probes.delete(accountId);
  });
  return probe.result;
}

// The request-facing timeout does not cancel credential persistence.
export async function drainCodexQuotaProbes() {
  await Promise.allSettled([...probes.values()].map(probe => probe.operation));
}

export async function recheckCodexQuota(connection, { afterReset = false } = {}) {
  const accountId = accountOf(connection);
  const snapshot = activeProofs(connection);
  if (!accountId || (!afterReset && !snapshot.length)) return false;
  const observation = await getObservation(connection, accountId, afterReset);
  if (!observation?.quota) return false;
  return Boolean(await updateProviderConnection(connection.id, current => recoveryPatch(current, accountId, snapshot, observation)));
}

export async function recheckCodexQuotaCandidates(connections) {
  const now = Date.now();
  const candidates = new Set(connections.map(accountOf));
  for (const [id, expires] of nextProbeAt) {
    if (expires <= now && !probes.has(id) && !candidates.has(id)) nextProbeAt.delete(id);
  }
  const eligible = connections.filter(connection => {
    const id = accountOf(connection);
    return probes.has(id) || (nextProbeAt.get(id) ?? 0) <= now;
  }).sort((a, b) => (nextProbeAt.get(accountOf(a)) ?? 0) - (nextProbeAt.get(accountOf(b)) ?? 0));
  const accounts = new Set();
  const selected = eligible.filter(connection => {
    const id = accountOf(connection);
    if (accounts.size < 2) accounts.add(id);
    return accounts.has(id);
  });
  const results = await Promise.allSettled(selected.map(connection => recheckCodexQuota(connection)));
  for (const result of results) {
    if (result.status === "rejected") log.warn("CODEX_QUOTA", `Quota reconciliation failed: ${result.reason?.name}`);
  }
}
