// GET /api/oci-accounts/[id]/vnics：列出執行個體的主要 VNIC（供流量查詢選擇）。
// query: region?, instance_id（必填）
import { errorResponse, jsonResponse } from "@/server/utils/http.js";
import { resolveOciAccount, toOciAccountHttpError } from "@/server/utils/oci-account.js";
import { ociRequestJson } from "@/server/utils/oci-request.js";
import { getPrimaryPrivateIpId } from "@/server/utils/oci-network.js";
import { validateInput } from "@/server/utils/validate.js";
import { ociFailureMessage } from "@/server/utils/oci-error.js";
import { getEnv } from "@/server/env";
import { requireApiSession } from "@/server/api-guard";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const denied = await requireApiSession(request);
  if (denied) return denied;
  const env = await getEnv();
  const { id } = await params;
  const accountId = Number(id);
  if (!Number.isInteger(accountId) || accountId <= 0) {
    return errorResponse(400, "帳號 ID 無效。");
  }
  const query = new URL(request.url).searchParams;
  const region = (query.get("region") || "").trim();
  const instanceId = (query.get("instance_id") || "").trim();
  const validation = validateInput(instanceId, "instanceOcid", "執行個體 OCID");
  if (!validation.valid) {
    return errorResponse(400, validation.error);
  }

  try {
    const { ociAccount, privateKeyPem } = await resolveOciAccount(env, accountId, {
      region: region || undefined,
    });
    const attachments = await ociRequestJson({
      account: ociAccount,
      privateKeyPem,
      method: "GET",
      path: "/20160918/vnicAttachments",
      query: { compartmentId: ociAccount.compartmentOcid, instanceId },
    });
    const attached = (Array.isArray(attachments) ? attachments : [])
      .filter(item => item?.vnicId)
      .map(item => String(item.vnicId));
    const items = await Promise.all(attached.map(async (vnicId) => {
      const vnic = await ociRequestJson({
        account: ociAccount,
        privateKeyPem,
        method: "GET",
        path: `/20160918/vnics/${encodeURIComponent(vnicId)}`,
      });
      // 保留 IP 綁定需要 private IP OCID；主要 private IP 讀取失敗不影響 VNIC 列表
      const privateIpId = await getPrimaryPrivateIpId(
        { account: ociAccount, privateKeyPem },
        vnicId,
      ).catch(() => null);
      return {
        vnicId,
        displayName: String(vnic?.displayName || ""),
        publicIp: String(vnic?.publicIp || ""),
        hostname: String(vnic?.hostnameLabel || ""),
        privateIpId,
      };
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
