// GET /api/network/vcns：列出 OCI VCN（含子網與安全清單數量）。
// query: account_id?, region?
import { errorResponse, jsonResponse } from "@/server/utils/http.js";
import { resolveOciAccount, toOciAccountHttpError } from "@/server/utils/oci-account.js";
import { listVcns, listSubnets, listSecurityLists } from "@/server/utils/oci-network.js";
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

  try {
    const { ociAccount, privateKeyPem } = await resolveOciAccount(
      env,
      accountId || undefined,
      { region: region || undefined },
    );
    const ctx = { account: ociAccount, privateKeyPem };
    const [vcns, subnets, lists] = await Promise.all([
      listVcns(ctx),
      listSubnets(ctx),
      listSecurityLists(ctx),
    ]);
    const subnetCount = new Map();
    for (const subnet of subnets.items) {
      const key = String(subnet?.vcnId || "");
      if (key) subnetCount.set(key, (subnetCount.get(key) || 0) + 1);
    }
    const listCount = new Map();
    for (const list of lists.items) {
      const key = String(list?.vcnId || "");
      if (key) listCount.set(key, (listCount.get(key) || 0) + 1);
    }
    return jsonResponse({
      items: vcns.items
        .filter(vcn => vcn?.id)
        .map(vcn => ({
          id: String(vcn.id),
          name: String(vcn.displayName || vcn.id),
          cidrBlock: String(vcn.cidrBlock || ""),
          state: String(vcn.lifecycleState || ""),
          subnetCount: subnetCount.get(String(vcn.id)) || 0,
          securityListCount: listCount.get(String(vcn.id)) || 0,
        })),
      region: ociAccount.region,
    });
  } catch (error) {
    const httpError = toOciAccountHttpError(error);
    return errorResponse(
      httpError.status,
      httpError.status === 500 ? ociFailureMessage(error) : httpError.body.error,
    );
  }
}
