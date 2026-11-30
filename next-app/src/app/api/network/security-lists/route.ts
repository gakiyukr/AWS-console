// GET /api/network/security-lists：列出 OCI 安全清單與其規則視圖。
// query: account_id?, region?, vcn_id?
import { errorResponse, jsonResponse, readJsonBody } from "@/server/utils/http.js";
import { resolveOciAccount, toOciAccountHttpError } from "@/server/utils/oci-account.js";
import { validateInput } from "@/server/utils/validate.js";
import { listSecurityLists, listVcns, listSubnets, toSecurityRuleView, createSecurityList } from "@/server/utils/oci-network.js";
import { ociFailureMessage } from "@/server/utils/oci-error.js";
import { appendOperationLog } from "@/server/utils/db.js";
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
    const subnets = await listSubnets(ctx);
    const vcnNames = new Map(vcns.items.map(vcn => [String(vcn.id), String(vcn.displayName || vcn.id)]));
    // 子網 → 安全清單關聯：securityListIds 第一筆是 OCI 的主要安全清單
    const usage = new Map<string, Array<{ id: string, name: string, primary: boolean }>>();
    for (const subnet of subnets.items) {
      const ids = Array.isArray(subnet?.securityListIds) ? subnet.securityListIds : [];
      ids.forEach((securityListId: unknown, index: number) => {
        const key = String(securityListId || "");
        if (!key) return;
        const list = usage.get(key) || [];
        list.push({
          id: String(subnet.id),
          name: String(subnet.displayName || subnet.id),
          primary: index === 0,
        });
        usage.set(key, list);
      });
    }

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
        subnets: usage.get(String(list.id)) || [],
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

// POST /api/network/security-lists：建立安全清單並綁定到指定 VCN。
// body: { accountId?, region?, vcnId, name }
export async function POST(request: Request): Promise<Response> {
  const denied = await requireApiSession(request);
  if (denied) return denied;
  const env = await getEnv();
  const body = /** @type {Record<string, unknown>} */ (await readJsonBody(request)) ?? {};
  const accountId = typeof body.accountId === "string" || typeof body.accountId === "number"
    ? String(body.accountId)
    : "";
  const region = typeof body.region === "string" ? body.region.trim() : "";
  const vcnId = typeof body.vcnId === "string" ? body.vcnId.trim() : "";
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const vcnValidation = validateInput(vcnId, "vcnOcid", "VCN OCID");
  if (!vcnValidation.valid) {
    return errorResponse(400, vcnValidation.error);
  }
  if (!name || name.length > 255) {
    return errorResponse(400, "名稱必須為 1 至 255 個字元");
  }

  try {
    const { ociAccount, privateKeyPem } = await resolveOciAccount(
      env,
      accountId || undefined,
      { region: region || undefined },
    );
    const created = await createSecurityList(
      { account: ociAccount, privateKeyPem },
      { vcnId, name },
    );
    try {
      await appendOperationLog(env.DB, {
        action: "security-list-create",
        ociAccountId: Number(ociAccount.id),
        instanceId: String(created?.id || ""),
        displayName: name,
        region: ociAccount.region,
        status: "success",
        detail: { vcn_id: vcnId },
      });
    } catch {
      // 稽核日誌失敗不影響操作結果
    }
    return jsonResponse({
      item: {
        id: String(created?.id || ""),
        name: String(created?.displayName || name),
        vcnId,
      },
    });
  } catch (error) {
    const httpError = toOciAccountHttpError(error);
    return errorResponse(
      httpError.status,
      httpError.status === 500 ? ociFailureMessage(error) : httpError.body.error,
    );
  }
}
