// GET /api/oci-accounts/[id]/traffic/summary：月度流量合計。
// query: region?, vnic_id?, year（必填）, month（必填）
// 無 vnic_id 時列出區域內前 10 台執行個體的 VNIC 逐一彙總（子請求上限內）。
import { errorResponse, jsonResponse } from "@/server/utils/http.js";
import { resolveOciAccount, toOciAccountHttpError } from "@/server/utils/oci-account.js";
import { getMonthlyTraffic } from "@/server/utils/oci-observability.js";
import { ociRequestJson } from "@/server/utils/oci-request.js";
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
  const vnicId = (query.get("vnic_id") || "").trim();
  const year = Number(query.get("year"));
  const month = Number(query.get("month"));
  if (!Number.isInteger(year) || year < 2020 || year > 2100 || !Number.isInteger(month) || month < 1 || month > 12) {
    return errorResponse(400, "年月參數無效");
  }

  try {
    const { ociAccount, privateKeyPem } = await resolveOciAccount(env, accountId, {
      region: region || undefined,
    });
    const ctx = { account: ociAccount, privateKeyPem };

    if (vnicId) {
      const result = await getMonthlyTraffic(ctx, {
        vnicId, year, month, region: ociAccount.region,
      });
      return jsonResponse({ ...result, vnicCount: 1, warnings: [] });
    }

    // 未指定 VNIC：列出前 10 台執行個體的 VNIC 彙總
    const instances = await ociRequestJson({
      account: ociAccount,
      privateKeyPem,
      method: "GET",
      path: "/20160918/instances",
      query: { compartmentId: ociAccount.compartmentOcid },
    });
    const list = (Array.isArray(instances) ? instances : []).filter(row => row?.id);
    const warnings: string[] = [];
    const vnicIds: string[] = [];
    for (const instance of list.slice(0, 10)) {
      try {
        const attachments = await ociRequestJson({
          account: ociAccount,
          privateKeyPem,
          method: "GET",
          path: "/20160918/vnicAttachments",
          query: { compartmentId: ociAccount.compartmentOcid, instanceId: instance.id },
        });
        for (const attachment of Array.isArray(attachments) ? attachments : []) {
          if (attachment?.vnicId) vnicIds.push(String(attachment.vnicId));
        }
      } catch {
        warnings.push(`讀取 ${instance.displayName || instance.id} 的 VNIC 失敗`);
      }
    }
    if (list.length > 10) {
      warnings.push(`僅統計前 10 台執行個體（共 ${list.length} 台）`);
    }

    let inbound = 0;
    let outbound = 0;
    for (const idValue of vnicIds) {
      try {
        const result = await getMonthlyTraffic(ctx, {
          vnicId: idValue, year, month, region: ociAccount.region,
        });
        inbound += result.inbound;
        outbound += result.outbound;
      } catch (error) {
        warnings.push(`VNIC ${idValue}：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return jsonResponse({
      inbound,
      outbound,
      instanceCount: Math.min(list.length, 10),
      vnicCount: vnicIds.length,
      warnings,
    });
  } catch (error) {
    const httpError = toOciAccountHttpError(error);
    return errorResponse(
      httpError.status,
      httpError.status === 500 ? ociFailureMessage(error) : httpError.body.error,
    );
  }
}
