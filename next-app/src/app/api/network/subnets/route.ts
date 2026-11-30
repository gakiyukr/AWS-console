// GET /api/network/subnets：列出子網與其安全清單（第一筆為主要）。
// query: account_id?, region?, vcn_id?
import { errorResponse, jsonResponse } from "@/server/utils/http.js";
import { resolveOciAccount, toOciAccountHttpError } from "@/server/utils/oci-account.js";
import { listSubnets, listSecurityLists, listVcns } from "@/server/utils/oci-network.js";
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
    const [subnets, lists, vcns] = await Promise.all([
      listSubnets(ctx, vcnId ? { vcnId } : {}),
      listSecurityLists(ctx),
      listVcns(ctx),
    ]);
    const listNames = new Map(lists.items.map(list => [String(list.id), String(list.displayName || list.id)]));
    const vcnNames = new Map(vcns.items.map(vcn => [String(vcn.id), String(vcn.displayName || vcn.id)]));

    return jsonResponse({
      items: subnets.items
        .filter(subnet => subnet?.id)
        .map(subnet => {
          const securityListIds: string[] = (Array.isArray(subnet.securityListIds) ? subnet.securityListIds : [])
            .map((value: unknown) => String(value))
            .filter(Boolean);
          return {
            id: String(subnet.id),
            name: String(subnet.displayName || subnet.id),
            vcnId: String(subnet.vcnId || ""),
            vcnName: vcnNames.get(String(subnet.vcnId)) || "",
            cidrBlock: String(subnet.cidrBlock || ""),
            availabilityDomain: String(subnet.availabilityDomain || ""),
            securityListIds,
            securityListNames: securityListIds.map((id: string) => listNames.get(id) || id),
          };
        }),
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
