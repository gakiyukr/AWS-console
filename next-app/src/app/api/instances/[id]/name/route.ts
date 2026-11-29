// PATCH /api/instances/[id]/name：修改執行個體顯示名稱（OCI displayName）。
// body: { accountId?, region?, name }
import { errorResponse, jsonResponse, readJsonBody, toHttpError } from "@/server/utils/http.js";
import { validateInput } from "@/server/utils/validate.js";
import { resolveOciAccount } from "@/server/utils/oci-account.js";
import { resolveInstanceContext } from "@/server/utils/oci-regions.js";
import { getInstance, updateInstance } from "@/server/utils/oci-compute.js";
import { ociFailureMessage } from "@/server/utils/oci-error.js";
import { appendOperationLog } from "@/server/utils/db.js";
import { getEnv } from "@/server/env";
import { requireApiSession } from "@/server/api-guard";

const MAX_BODY_BYTES = 10240;

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const denied = await requireApiSession(request);
  if (denied) return denied;
  const env = await getEnv();

  if (Number(request.headers.get("content-length") || 0) > MAX_BODY_BYTES) {
    return errorResponse(413, "請求內容過大。");
  }
  const { id } = await params;
  const idValidation = validateInput(id, "instanceOcid", "執行個體 OCID");
  if (!idValidation.valid) {
    return errorResponse(400, idValidation.error);
  }
  const body = /** @type {Record<string, unknown>} */ (await readJsonBody(request)) ?? {};
  const accountId = typeof body.accountId === "string" || typeof body.accountId === "number"
    ? String(body.accountId)
    : "";
  const region = typeof body.region === "string" ? body.region.trim() : "";
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 255) {
    return errorResponse(400, "名稱必須為 1 至 255 個字元");
  }

  try {
    const resolved = await resolveOciAccount(env, accountId || undefined, { region: region || undefined });
    const instanceCtx = await resolveInstanceContext(env, resolved, id, region);
    const current = await getInstance(instanceCtx, id);
    const previousName = String(current?.displayName || "");
    await updateInstance(instanceCtx, id, { displayName: name });
    try {
      await appendOperationLog(env.DB, {
        action: "rename",
        ociAccountId: Number(instanceCtx.account.id),
        instanceId: id,
        displayName: name,
        region: instanceCtx.region,
        status: "success",
        detail: { previous_name: previousName, new_name: name },
      });
    } catch {
      // 稽核日誌失敗不影響操作結果
    }
    return jsonResponse({ ok: true, name });
  } catch (error) {
    const httpError = toHttpError(error);
    return errorResponse(
      httpError.status,
      httpError.status === 500 ? ociFailureMessage(error) : httpError.body.error,
    );
  }
}
