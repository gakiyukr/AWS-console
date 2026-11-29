// POST /api/oci-accounts/[id]/iam/settings/notification-recipients：設定域通知收件人。
// body: { recipients: string[] }（最多 10 個 email）
import { errorResponse, jsonResponse, readJsonBody } from "@/server/utils/http.js";
import { resolveOciAccount, toOciAccountHttpError } from "@/server/utils/oci-account.js";
import { getDefaultDomainUrl, setNotificationRecipients } from "@/server/utils/oci-identity.js";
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
  const raw = Array.isArray(body.recipients) ? body.recipients : [];
  if (raw.length > 10) {
    return errorResponse(400, "收件人最多 10 個");
  }
  const recipients = raw.map((value: unknown) => String(value || "").trim()).filter(Boolean);
  for (const email of recipients) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return errorResponse(400, `Email 格式不正確：${email}`);
    }
  }

  try {
    const { ociAccount, privateKeyPem } = await resolveOciAccount(env, accountId);
    const ctx = { account: ociAccount, privateKeyPem };
    const domainUrl = await getDefaultDomainUrl(ctx);
    const result = await setNotificationRecipients(ctx, domainUrl, recipients);
    try {
      await appendOperationLog(env.DB, {
        action: "iam-notification-recipients",
        ociAccountId: accountId,
        region: ociAccount.region,
        status: "success",
        detail: { recipients: result.recipients },
      });
    } catch {
      // 稽核日誌失敗不影響操作結果
    }
    return jsonResponse({ ok: true, recipients: result.recipients });
  } catch (error) {
    const httpError = toOciAccountHttpError(error);
    return errorResponse(
      httpError.status,
      httpError.status === 500 ? ociFailureMessage(error) : httpError.body.error,
    );
  }
}
