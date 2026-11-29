// GET /api/network/security-lists：列出 OCI 安全清單與其規則視圖。
// query: account_id?, region?, vcn_id?
import { errorResponse, jsonResponse } from "@/server/utils/http.js";
import { resolveOciAccount, toOciAccountHttpError } from "@/server/utils/oci-account.js";
import { listSecurityLists, listVcns, toSecurityRuleView } from "@/server/utils/oci-network.js";
import { ociFailureMessage } from "@/server/utils/oci-error.js";
import { getEnv } from "@/server/env";
import { requireApiSession } from "@/server/api-guard";

export async function GET(request: Request): Promise<Response> {
  const denied = await requireApiSession(request);
  if (denied) return denied;
  const env = await getEnv();
  const query = new URL(request.url).searchParams;
  const accountId = query.get("account_id") || "";
  const region = query.get("region") || "";
  const vcnId = query.get("vcn_id") || "";

  try {
    const { ociAccount, privateKeyPem } = await resolveOciAccount(
      env,
      accountId || undefined,
      { region: region || undefined },
    );
    const ctx = { account: ociAccount, privateKeyPem };
    const lists = await listSecurityLists(ctx);
    const vcns = await listVcns(ctx);
    const vcnNames = new Map(vcns.items.map(vcn => [String(vcn.id), String(vcn.displayName || vcn.id)]));

    const items = lists.items
      .filter(list => list?.id)
      .filter(list => !vcnId || String(list.vcnId) === vcnId)
      .map(list => ({
        id: String(list.id),
        name: String(list.displayName || list.id),
        vcnId: String(list.vcnId || ""),
        vcnName: vcnNames.get(String(list.vcnId)) || "",
        ingress: (Array.isArray(list.ingressSecurityRules) ? list.ingressSecurityRules : [])
          .map((rule: unknown) => toSecurityRuleView(rule, "ingress")),
        egress: (Array.isArray(list.egressSecurityRules) ? list.egressSecurityRules : [])
          .map((rule: unknown) => toSecurityRuleView(rule, "egress")),
      }));
    return jsonResponse({ items, region: ociAccount.region });
  } catch (error) {
    const httpError = toOciAccountHttpError(error);
    return errorResponse(
      httpError.status,
      httpError.status === 500 ? ociFailureMessage(error) : httpError.body.error,
    );
  }
}
