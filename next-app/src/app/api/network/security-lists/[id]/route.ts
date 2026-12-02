// DELETE /api/network/security-lists/[id]：刪除安全清單。
// VCN 的 Default Security List 由 OCI 拒絕刪除，錯誤原文直接上拋。
// body: { accountId?, region? }
import { errorResponse, jsonResponse, readJsonBody } from "@/server/utils/http.js";
import { validateInput } from "@/server/utils/validate.js";
import { resolveOciAccount, toOciAccountHttpError } from "@/server/utils/oci-account.js";
import { deleteSecurityList, renameSecurityList } from "@/server/utils/oci-network.js";
import { ociFailureMessage } from "@/server/utils/oci-error.js";
import { appendOperationLog } from "@/server/utils/db.js";
import { getEnv } from "@/server/env";
import { requireApiSession } from "@/server/api-guard";


export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const denied = await requireApiSession(request);
  if (denied) return denied;
  const env = await getEnv();
  const { id } = await params;
  const idValidation = validateInput(id, "ocid", "安全清單 OCID");
  if (!idValidation.valid) return errorResponse(400, idValidation.error);
  if (Number(request.headers.get("content-length") || 0) > 10240) return errorResponse(413, "請求內容過大。");
  const body = /** @type {Record<string, unknown>} */ (await readJsonBody(request)) ?? {};
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 255) return errorResponse(400, "安全清單名稱必須為 1 至 255 個字元。");
  const accountId = typeof body.accountId === "string" || typeof body.accountId === "number" ? String(body.accountId) : "";
  const region = typeof body.region === "string" ? body.region.trim() : "";
  try {
    const { ociAccount, privateKeyPem } = await resolveOciAccount(env, accountId || undefined, { region: region || undefined });
    await renameSecurityList({ account: ociAccount, privateKeyPem }, id, name);
    try {
      await appendOperationLog(env.DB, { action: "security-list-rename", ociAccountId: Number(ociAccount.id), instanceId: id, region: ociAccount.region, status: "success", detail: { name } });
    } catch {
      // 稽核日誌失敗不影響操作結果
    }
    return jsonResponse({ ok: true });
  } catch (error) {
    const httpError = toOciAccountHttpError(error);
    return errorResponse(httpError.status, httpError.status === 500 ? ociFailureMessage(error) : httpError.body.error);
  }
}
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const denied = await requireApiSession(request);
  if (denied) return denied;
  const env = await getEnv();
  const { id } = await params;
  const idValidation = validateInput(id, "ocid", "安全清單 OCID");
  if (!idValidation.valid) {
    return errorResponse(400, idValidation.error);
  }
  const body = /** @type {Record<string, unknown>} */ (await readJsonBody(request)) ?? {};
  const accountId = typeof body.accountId === "string" || typeof body.accountId === "number"
    ? String(body.accountId)
    : "";
  const region = typeof body.region === "string" ? body.region.trim() : "";

  try {
    const { ociAccount, privateKeyPem } = await resolveOciAccount(
      env,
      accountId || undefined,
      { region: region || undefined },
    );
    await deleteSecurityList({ account: ociAccount, privateKeyPem }, id);
    try {
      await appendOperationLog(env.DB, {
        action: "security-list-delete",
        ociAccountId: Number(ociAccount.id),
        instanceId: id,
        region: ociAccount.region,
        status: "success",
      });
    } catch {
      // 稽核日誌失敗不影響操作結果
    }
    return jsonResponse({ ok: true });
  } catch (error) {
    const httpError = toOciAccountHttpError(error);
    return errorResponse(
      httpError.status,
      httpError.status === 500 ? ociFailureMessage(error) : httpError.body.error,
    );
  }
}
