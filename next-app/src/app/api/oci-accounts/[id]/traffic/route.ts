// GET /api/oci-accounts/[id]/traffic：單一 VNIC 的入站/出站流量時間序列。
// query: region?, vnic_id（必填）, start, end（ISO）, interval（1m/5m/60m）
import { errorResponse, jsonResponse } from "@/server/utils/http.js";
import { resolveOciAccount, toOciAccountHttpError } from "@/server/utils/oci-account.js";
import { getTrafficData } from "@/server/utils/oci-observability.js";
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
  const start = (query.get("start") || "").trim();
  const end = (query.get("end") || "").trim();
  const interval = (query.get("interval") || "5m").trim();
  if (!vnicId) {
    return errorResponse(400, "請提供 vnic_id");
  }
  if (!start || !end) {
    return errorResponse(400, "請提供 start 與 end");
  }

  try {
    const { ociAccount, privateKeyPem } = await resolveOciAccount(env, accountId, {
      region: region || undefined,
    });
    const points = await getTrafficData(
      { account: ociAccount, privateKeyPem },
      { vnicId, start, end, interval, region: ociAccount.region },
    );
    return jsonResponse({ points });
  } catch (error) {
    const httpError = toOciAccountHttpError(error);
    return errorResponse(
      httpError.status,
      httpError.status === 500 ? ociFailureMessage(error) : httpError.body.error,
    );
  }
}
