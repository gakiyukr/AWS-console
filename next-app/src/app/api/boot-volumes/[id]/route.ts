// PATCH /api/boot-volumes/[id]：擴容或調整引導卷效能（VPUs/GB）。
// DELETE /api/boot-volumes/[id]：刪除未掛載的引導卷。
// body: { accountId?, region?, sizeInGBs?, vpusPerGB? }
import { errorResponse, jsonResponse, readJsonBody, toHttpError } from "@/server/utils/http.js";
import { validateInput } from "@/server/utils/validate.js";
import { resolveOciAccount } from "@/server/utils/oci-account.js";
import {
  getBootVolume,
  updateBootVolume,
  deleteBootVolume,
  listBootVolumeAttachments,
} from "@/server/utils/oci-compute.js";
import { ociFailureMessage } from "@/server/utils/oci-error.js";
import { appendOperationLog } from "@/server/utils/db.js";
import { getEnv } from "@/server/env";
import { requireApiSession } from "@/server/api-guard";

const MAX_BODY_BYTES = 10240;

async function resolveBody(request: Request) {
  const body = /** @type {Record<string, unknown>} */ (await readJsonBody(request)) ?? {};
  const accountId = typeof body.accountId === "string" || typeof body.accountId === "number"
    ? String(body.accountId)
    : "";
  const region = typeof body.region === "string" ? body.region.trim() : "";
  return { body, accountId, region };
}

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
  const idValidation = validateInput(id, "ocid", "引導卷 OCID");
  if (!idValidation.valid) {
    return errorResponse(400, idValidation.error);
  }
  const { body, accountId, region } = await resolveBody(request);

  const sizeInGBs = body.sizeInGBs !== undefined ? Number(body.sizeInGBs) : undefined;
  const vpusPerGB = body.vpusPerGB !== undefined ? Number(body.vpusPerGB) : undefined;
  if (sizeInGBs === undefined && vpusPerGB === undefined) {
    return errorResponse(400, "請提供 sizeInGBs 或 vpusPerGB");
  }
  if (sizeInGBs !== undefined && (!Number.isInteger(sizeInGBs) || sizeInGBs < 50 || sizeInGBs > 32768)) {
    return errorResponse(400, "引導卷大小須為 50–32768 GB 的整數");
  }
  if (vpusPerGB !== undefined && (!Number.isInteger(vpusPerGB) || vpusPerGB < 0 || vpusPerGB > 120)) {
    return errorResponse(400, "VPUs/GB 須為 0–120 的整數（10 的倍數）");
  }

  try {
    const { ociAccount, privateKeyPem } = await resolveOciAccount(
      env,
      accountId || undefined,
      { region: region || undefined },
    );
    const ctx = { account: ociAccount, privateKeyPem };
    const current = await getBootVolume(ctx, id);
    await updateBootVolume(ctx, id, {
      ...(sizeInGBs !== undefined ? { sizeInGBs } : {}),
      ...(vpusPerGB !== undefined ? { vpusPerGB } : {}),
    });
    try {
      await appendOperationLog(env.DB, {
        action: "boot-volume-update",
        ociAccountId: Number(ociAccount.id),
        instanceId: id,
        displayName: String(current?.displayName || id),
        region: ociAccount.region,
        status: "success",
        detail: { size_in_gbs: sizeInGBs, vpus_per_gb: vpusPerGB },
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

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const denied = await requireApiSession(request);
  if (denied) return denied;
  const env = await getEnv();
  const { id } = await params;
  const idValidation = validateInput(id, "ocid", "引導卷 OCID");
  if (!idValidation.valid) {
    return errorResponse(400, idValidation.error);
  }
  const { accountId, region } = await resolveBody(request);

  try {
    const { ociAccount, privateKeyPem } = await resolveOciAccount(
      env,
      accountId || undefined,
      { region: region || undefined },
    );
    const ctx = { account: ociAccount, privateKeyPem };
    const attachments = await listBootVolumeAttachments(ctx);
    const attached = attachments.find(item => String(item?.bootVolumeId) === id && item?.instanceId);
    if (attached) {
      return errorResponse(409, "此引導卷仍掛載於執行個體，請先終止或分離後再刪除。");
    }
    const current = await getBootVolume(ctx, id);
    await deleteBootVolume(ctx, id);
    try {
      await appendOperationLog(env.DB, {
        action: "boot-volume-delete",
        ociAccountId: Number(ociAccount.id),
        instanceId: id,
        displayName: String(current?.displayName || id),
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
