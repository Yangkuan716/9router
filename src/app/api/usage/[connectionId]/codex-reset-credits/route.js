import "open-sse/index.js";

import { createHash } from "node:crypto";
import { getProviderConnectionById } from "@/lib/localDb";
import { codexAccountData } from "@/sse/services/codexAccount.js";
import { claimCodexReset, finishCodexReset, getPendingCodexReset } from "@/lib/db/repos/codexResetRepo.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import {
  consumeCodexRateLimitResetCredit,
  getCodexAccountId,
  getCodexRateLimitResetCredits,
  selectCodexResetCredit,
} from "open-sse/services/usage/codex.js";
import { recheckCodexQuota } from "@/sse/services/codexQuota.js";
import { checkAndRefreshToken } from "@/sse/services/tokenRefresh.js";

function failure(code, message, status) {
  return Response.json({ code, reset: false, message }, { status });
}

async function getContext(connectionId) {
  const connection = await getProviderConnectionById(connectionId);
  if (!connection) return failure("not_found", "Connection not found.", 404);
  if (connection.provider !== "codex" || !["oauth", "access_token"].includes(connection.authType)) {
    return failure("invalid_connection", "A Codex OAuth or access-token connection is required.", 400);
  }
  const proxy = await resolveConnectionProxyConfig(connection.providerSpecificData);
  return {
    connection,
    proxy: { ...proxy, strictProxy: true },
    data: codexAccountData(connection),
  };
}

async function refresh(context, force = false) {
  if (context.connection.authType !== "oauth" || !context.connection.refreshToken) return false;
  const previousToken = context.connection.accessToken;
  context.connection = await checkAndRefreshToken("codex", {
    ...context.connection,
    providerSpecificData: { ...context.connection.providerSpecificData, ...context.proxy },
  }, { force });
  const data = codexAccountData(context.connection);
  if (getCodexAccountId(context.data) !== getCodexAccountId(data)) {
    throw new Error("Codex account changed. Reload the reset credits before continuing.");
  }
  return context.connection.accessToken !== previousToken;
}

async function list(context) {
  await refresh(context);
  const request = () => getCodexRateLimitResetCredits(context.connection.accessToken, context.proxy, context.data);
  try {
    return await request();
  } catch (error) {
    if (error.status !== 401 || !await refresh(context, true)) throw error;
    return request();
  }
}

function accountKey(context) {
  const id = getCodexAccountId(context.data);
  return id && createHash("sha256").update(id).digest("hex");
}

async function reconcile(account, operation, credits) {
  const credit = credits.find(credit => credit.id === operation.creditId);
  if (!["redeemed", "expired"].includes(credit?.status)) return false;
  await finishCodexReset(account, operation, true);
  return true;
}

async function syncQuota(context) {
  try {
    const latest = await getProviderConnectionById(context.connection.id);
    if (latest?.isActive && getCodexAccountId(codexAccountData(latest)) === getCodexAccountId(context.data)) {
      await recheckCodexQuota(latest, { afterReset: true });
    }
  } catch (error) {
    console.warn(`[Codex Reset Credits] Failed to reconcile quota: ${error.name}`);
  }
}

export async function GET(_request, { params }) {
  try {
    const { connectionId } = await params;
    const context = await getContext(connectionId);
    if (context instanceof Response) return context;
    const result = await list(context);
    const account = accountKey(context);
    const pending = account ? await getPendingCodexReset(account) : null;
    const unresolved = pending && !await reconcile(account, pending, result.credits);
    if (pending && !unresolved) await syncQuota(context);
    return Response.json({
      ...result,
      account,
      pendingCreditId: unresolved ? pending.creditId : null,
      nextCredit: account && !unresolved ? selectCodexResetCredit(result.credits) : null,
    });
  } catch (error) {
    return failure("credits_unavailable", "Codex reset credits could not be loaded.", error.status === 401 ? 401 : 502);
  }
}

export async function POST(request, { params }) {
  let operation;
  try {
    const { account, creditId } = await request.json().catch(() => ({})) ?? {};
    if (typeof account !== "string" || typeof creditId !== "string" || !creditId) {
      return failure("credit_required", "Reload and confirm the Codex credit to redeem.", 400);
    }
    const { connectionId } = await params;
    const context = await getContext(connectionId);
    if (context instanceof Response) return context;
    if (account !== accountKey(context)) {
      return failure("account_changed", "Reload and confirm the Codex account before redeeming.", 409);
    }

    const { credits } = await list(context);
    const pending = await getPendingCodexReset(account);
    if (pending) {
      const resolved = await reconcile(account, pending, credits);
      if (resolved) await syncQuota(context);
      return resolved
        ? failure("credit_resolved", "The earlier credit is no longer available. Reload before confirming another.", 409)
        : failure("redemption_pending", "The earlier redemption has not been confirmed by Codex.", 409);
    }
    if (!selectCodexResetCredit(credits.filter(credit => credit.id === creditId))) {
      return failure("credit_unavailable", "The selected Codex credit is no longer available.", 409);
    }
    operation = await claimCodexReset(account, creditId);
    if (!operation) {
      return failure("redemption_conflict", "A redemption for this account or credit was already requested.", 409);
    }

    const consume = () => consumeCodexRateLimitResetCredit(
      context.connection.accessToken, operation.requestId, creditId, context.proxy, context.data,
    );
    let result = await consume();
    if (result.status === 401 && await refresh(context, true)) result = await consume();

    if (result.status === 401) {
      await finishCodexReset(account, operation, false);
      return failure("unauthorized", "Re-authorize this Codex connection before redeeming.", 401);
    }
    if (result.status < 300 && result.code === "reset" && (!result.creditId || result.creditId === creditId)) {
      await finishCodexReset(account, operation, true);
      await syncQuota(context);
      return Response.json({
        code: "reset", reset: true, windows_reset: result.windowsReset,
        redeemRequestId: operation.requestId, credit: { id: creditId },
      });
    }
    if (result.status < 500 && ["nothing_to_reset", "no_credit", "already_redeemed"].includes(result.code)) {
      await finishCodexReset(account, operation, result.code === "already_redeemed");
      return failure(result.code, "Codex did not apply a reset with the selected credit.", 409);
    }
  } catch (error) {
    if (!operation) {
      return failure("credits_unavailable", "Codex reset credits could not be verified.", error.status === 401 ? 401 : 502);
    }
  }
  return failure("redemption_pending", "Codex did not confirm the redemption. Check the credit status before continuing.", 409);
}
