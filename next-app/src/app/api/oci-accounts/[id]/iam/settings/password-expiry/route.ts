// POST /api/oci-accounts/[id]/iam/settings/password-expiry：設定網域密碼過期天數。
// body: { days }（0 = 永不過期，上限 99999）
import { errorResponse, jsonResponse, readJsonBody } from "@/server/utils/http.js";
import { resolveOciAccount, toOciAccountHttpError } from "@/server/utils/oci-account.js";
import { getDefaultDomainUrl, setPasswordExpiry } from "@/server/utils/oci-identity.js";
import { ociFailureMessage } from "@/server/utils/oci-error.js";
import { appendOperationLog } from "@/server/utils/db.js";
import { getEnv } from "@/server/env";
import { requireApiSession } from "@/server/api-guard";

const MAX_BODY_BYTES = 10240;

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
  if (Number(request.headers.get("content-length") || 0) > MAX_BODY_BYTES) {
    return errorResponse(413, "請求內容過大。");
  }
  const body = /** @type {Record<string, unknown>} */ (await readJsonBody(request)) ?? {};
  const days = Number(body.days);
  if (!Number.isFinite(days) || days < 0 || days > 99999) {
    return errorResponse(400, "天數須為 0-99999（0 表示永不過期）");
  }

  try {
    const { ociAccount, privateKeyPem } = await resolveOciAccount(env, accountId);
    const ctx = { account: ociAccount, privateKeyPem };
    const domainUrl = await getDefaultDomainUrl(ctx);
    const result = await setPasswordExpiry(ctx, domainUrl, days);
    try {
      await appendOperationLog(env.DB, {
        action: "iam-password-expiry",
        ociAccountId: accountId,
        region: ociAccount.region,
        status: "success",
        detail: { days: result.days },
      });
    } catch {
      // 稽核日誌失敗不影響操作結果
    }
    return jsonResponse({ ok: true, days: result.days });
  } catch (error) {
    const httpError = toOciAccountHttpError(error);
    return errorResponse(
      httpError.status,
      httpError.status === 500 ? ociFailureMessage(error) : httpError.body.error,
    );
  }
}
