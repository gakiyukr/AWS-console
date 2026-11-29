// POST /api/oci-accounts/[id]/iam/users/[uid]/action：IAM 使用者操作。
// body: { action: "update" | "delete" | "resetPassword" | "clearApiKeys", email?, description? }
// resetPassword 回傳的一次性控制台密碼只在本次回應出現。
import { errorResponse, jsonResponse, readJsonBody } from "@/server/utils/http.js";
import { resolveOciAccount, toOciAccountHttpError } from "@/server/utils/oci-account.js";
import {
  updateIamUser,
  deleteIamUser,
  resetIamUserPassword,
  clearUserApiKeys,
} from "@/server/utils/oci-identity.js";
import { ociFailureMessage } from "@/server/utils/oci-error.js";
import { appendOperationLog } from "@/server/utils/db.js";
import { getEnv } from "@/server/env";
import { requireApiSession } from "@/server/api-guard";

const MAX_BODY_BYTES = 10240;
// 靜態字串集合以 Record 表達
const ACTIONS: Record<string, true> = {
  update: true,
  delete: true,
  resetPassword: true,
  clearApiKeys: true,
};

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string, uid: string }> },
): Promise<Response> {
  const denied = await requireApiSession(request);
  if (denied) return denied;
  const env = await getEnv();
  const { id, uid } = await params;
  const accountId = Number(id);
  if (!Number.isInteger(accountId) || accountId <= 0) {
    return errorResponse(400, "帳號 ID 無效。");
  }
  if (!uid || uid.length > 512) {
    return errorResponse(400, "使用者 ID 無效");
  }
  if (Number(request.headers.get("content-length") || 0) > MAX_BODY_BYTES) {
    return errorResponse(413, "請求內容過大。");
  }
  const body = /** @type {Record<string, unknown>} */ (await readJsonBody(request)) ?? {};
  const action = typeof body.action === "string" ? body.action.trim() : "";
  if (ACTIONS[action] !== true) {
    return errorResponse(400, "不支援的操作");
  }

  try {
    const { ociAccount, privateKeyPem } = await resolveOciAccount(env, accountId);
    const ctx = { account: ociAccount, privateKeyPem };
    let result: Record<string, unknown>;
    if (action === "update") {
      const email = typeof body.email === "string" ? body.email.trim() : undefined;
      const description = typeof body.description === "string" ? body.description.trim() : undefined;
      if (email !== undefined && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return errorResponse(400, "Email 格式不正確");
      }
      await updateIamUser(ctx, uid, { email, description });
      result = { ok: true };
    } else if (action === "delete") {
      await deleteIamUser(ctx, uid);
      result = { ok: true };
    } else if (action === "resetPassword") {
      const { password } = await resetIamUserPassword(ctx, uid);
      result = { ok: true, password };
    } else {
      const { count } = await clearUserApiKeys(ctx, uid);
      result = { ok: true, count };
    }

    try {
      await appendOperationLog(env.DB, {
        action: `iam-user-${action}`,
        ociAccountId: accountId,
        instanceId: uid,
        region: ociAccount.region,
        status: "success",
        // 一次性密碼絕不寫入日誌
        detail: action === "clearApiKeys" ? { count: result.count } : { action },
      });
    } catch {
      // 稽核日誌失敗不影響操作結果
    }
    return jsonResponse(result);
  } catch (error) {
    const httpError = toOciAccountHttpError(error);
    return errorResponse(
      httpError.status,
      httpError.status === 500 ? ociFailureMessage(error) : httpError.body.error,
    );
  }
}
