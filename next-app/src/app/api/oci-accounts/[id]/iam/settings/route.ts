// GET /api/oci-accounts/[id]/iam/settings：域級設定（密碼過期天數、通知收件人）。
// 需要 Identity Domain 管理權限；讀取失敗以 409 回報提示，不影響其他 IAM 功能。
import { errorResponse, jsonResponse } from "@/server/utils/http.js";
import { resolveOciAccount, toOciAccountHttpError } from "@/server/utils/oci-account.js";
import {
  getDefaultDomainUrl,
  listPasswordPolicies,
  getNotificationRecipients,
} from "@/server/utils/oci-identity.js";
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

  try {
    const { ociAccount, privateKeyPem } = await resolveOciAccount(env, accountId);
    const ctx = { account: ociAccount, privateKeyPem };
    const domainUrl = await getDefaultDomainUrl(ctx);
    const [policies, recipients] = await Promise.all([
      listPasswordPolicies(ctx, domainUrl).catch(() => []),
      getNotificationRecipients(ctx, domainUrl).catch(() => []),
    ]);
    const custom = policies.find((policy: { passwordStrength?: string, passwordExpiresAfter?: number }) => policy?.passwordStrength === "Custom");
    return jsonResponse({
      passwordExpiresAfter: typeof custom?.passwordExpiresAfter === "number"
        ? custom.passwordExpiresAfter
        : null,
      recipients,
      domainUrl,
    });
  } catch (error) {
    const httpError = toOciAccountHttpError(error);
    const message = httpError.status === 500 ? ociFailureMessage(error) : httpError.body.error;
    return errorResponse(httpError.status === 500 ? 409 : httpError.status, message);
  }
}
