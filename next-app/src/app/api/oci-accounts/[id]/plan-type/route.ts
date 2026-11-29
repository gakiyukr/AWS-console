// POST /api/oci-accounts/[id]/plan-type：偵測並快取 tenancy 套餐類型。
// 需 OSP Gateway（訂閱資訊）讀取權限；無權限時回 409（屬正常，不影響其他功能）。
import { errorResponse, jsonResponse } from "@/server/utils/http.js";
import { resolveOciAccount, toOciAccountHttpError } from "@/server/utils/oci-account.js";
import { getPlanType } from "@/server/utils/oci-observability.js";
import { ociFailureMessage } from "@/server/utils/oci-error.js";
import { getEnv } from "@/server/env";
import { requireApiSession } from "@/server/api-guard";

export async function POST(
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

  try {
    const { ociAccount, privateKeyPem } = await resolveOciAccount(env, accountId);
    const plan = await getPlanType({ account: ociAccount, privateKeyPem });
    if (!plan) {
      return errorResponse(
        409,
        "無法取得套餐類型：此 API Key 可能沒有 OSP Gateway（訂閱資訊）權限。",
      );
    }
    try {
      await env.DB
        .prepare("UPDATE oci_accounts SET plan_type = ?1, updated_at = datetime('now') WHERE id = ?2")
        .bind(plan.planType, accountId)
        .run();
    } catch {
      // 快取失敗不影響回應
    }
    return jsonResponse({ planType: plan.planType, accountType: plan.accountType });
  } catch (error) {
    const httpError = toOciAccountHttpError(error);
    return errorResponse(
      httpError.status,
      httpError.status === 500 ? ociFailureMessage(error) : httpError.body.error,
    );
  }
}
