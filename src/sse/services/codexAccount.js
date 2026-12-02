import { extractCodexAccountInfo } from "@/lib/oauth/providerHelpers.js";
import { getCodexAccountId } from "open-sse/services/usage/codex.js";

export function codexAccountData(connection) {
  const configured = connection.providerSpecificData;
  const accountId = getCodexAccountId(configured)
    || extractCodexAccountInfo(connection.accessToken).chatgptAccountId;
  return { ...configured, workspaceId: accountId };
}
