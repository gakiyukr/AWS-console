// DELETE /api/network/subnets/[id]：刪除子網（仍有 VNIC 時 OCI 會拒絕）。
// body: { accountId?, region? }
import { errorResponse, jsonResponse, readJsonBody, toHttpError } from "@/server/utils/http.js";
import { validateInput } from "@/server/utils/validate.js";
import { resolveOciAccount } from "@/server/utils/oci-account.js";
import { deleteSubnet, updateSubnetSecurityLists } from "@/server/utils/oci-network.js";
import { ociFailureMessage } from "@/server/utils/oci-error.js";
import { appendOperationLog } from "@/server/utils/db.js";
import { getEnv } from "@/server/env";
import { requireApiSession } from "@/server/api-guard";

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const denied = await requireApiSession(request);
  if (denied) return denied;
  const env = await getEnv();
  const { id } = await params;
  const idValidation = validateInput(id, "ocid", "子網 OCID");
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
    await deleteSubnet({ account: ociAccount, privateKeyPem }, id);
    try {
      await appendOperationLog(env.DB, {
        action: "subnet-delete",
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
    const httpError = toHttpError(error);
    return errorResponse(
      httpError.status,
      httpError.status === 500 ? ociFailureMessage(error) : httpError.body.error,
    );
  }
}

// PUT /api/network/subnets/[id]：更新子網的安全清單（第一筆為主要）。
// body: { accountId?, region?, securityListIds: string[] }
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const denied = await requireApiSession(request);
  if (denied) return denied;
  const env = await getEnv();
  const { id } = await params;
  const idValidation = validateInput(id, "ocid", "子網 OCID");
  if (!idValidation.valid) {
    return errorResponse(400, idValidation.error);
  }
  const body = /** @type {Record<string, unknown>} */ (await readJsonBody(request)) ?? {};
  const accountId = typeof body.accountId === "string" || typeof body.accountId === "number"
    ? String(body.accountId)
    : "";
  const region = typeof body.region === "string" ? body.region.trim() : "";
  const rawList = Array.isArray(body.securityListIds) ? body.securityListIds : [];
  const securityListIds = rawList
    .map((value: unknown) => String(value || "").trim())
    .filter(Boolean);
  if (securityListIds.length === 0) {
    return errorResponse(400, "至少需要一份安全清單");
  }
  for (const securityListId of securityListIds) {
    const validation = validateInput(securityListId, "ocid", "安全清單 OCID");
    if (!validation.valid) {
      return errorResponse(400, validation.error);
    }
  }

  try {
    const { ociAccount, privateKeyPem } = await resolveOciAccount(
      env,
      accountId || undefined,
      { region: region || undefined },
    );
    await updateSubnetSecurityLists({ account: ociAccount, privateKeyPem }, id, securityListIds);
    try {
      await appendOperationLog(env.DB, {
        action: "subnet-security-lists",
        ociAccountId: Number(ociAccount.id),
        instanceId: id,
        region: ociAccount.region,
        status: "success",
        detail: { security_list_ids: securityListIds },
      });
    } catch {
      // 稽核日誌失敗不影響操作結果
    }
    return jsonResponse({ ok: true });
  } catch (error) {
    const httpError = toHttpError(error);
    return errorResponse(
      httpError.status,
      httpError.status === 500 ? ociFailureMessage(error) : httpError.body.error,
    );
  }
}
