// POST /api/oci-accounts/[id]/iam/users：建立 IAM 使用者（可加入 Administrators 群組）。
// body: { name, email, description?, admin? }
import { errorResponse, jsonResponse, readJsonBody } from "@/server/utils/http.js";
import { resolveOciAccount, toOciAccountHttpError } from "@/server/utils/oci-account.js";
import { createIamUser } from "@/server/utils/oci-identity.js";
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
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const email = typeof body.email === "string" ? body.email.trim() : "";
  const description = typeof body.description === "string" ? body.description.trim() : "";
  const admin = body.admin !== false;
  if (!name || name.length > 100) {
    return errorResponse(400, "使用者名稱長度須為 1-100");
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return errorResponse(400, "Email 格式不正確");
  }

  try {
    const { ociAccount, privateKeyPem } = await resolveOciAccount(env, accountId);
    const item = await createIamUser(
      { account: ociAccount, privateKeyPem },
      { name, email, description: description || undefined, admin },
    );
    try {
      await appendOperationLog(env.DB, {
        action: "iam-user-create",
        ociAccountId: accountId,
        region: ociAccount.region,
        status: "success",
        detail: { name, email, admin, admin_group: item.adminGroupId },
      });
    } catch {
      // 稽核日誌失敗不影響操作結果
    }
    return jsonResponse({ item });
  } catch (error) {
    const httpError = toOciAccountHttpError(error);
    return errorResponse(
      httpError.status,
      httpError.status === 500 ? ociFailureMessage(error) : httpError.body.error,
    );
  }
}
