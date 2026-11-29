// PATCH /api/instances/[id]/spec：修改執行個體規格（OCPU／記憶體）。
// 只適用 Flex shape；未提供的欄位沿用目前值。
// body: { accountId?, region?, ocpus?, memoryInGBs? }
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
const A1_MAX_OCPUS = 4;
const A1_MAX_MEMORY_GB = 24;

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
  const rawOcpus = body.ocpus;
  const rawMemory = body.memoryInGBs;
  if (rawOcpus === undefined && rawMemory === undefined) {
    return errorResponse(400, "請提供 ocpus 或 memoryInGBs");
  }

  try {
    const resolved = await resolveOciAccount(env, accountId || undefined, { region: region || undefined });
    const instanceCtx = await resolveInstanceContext(env, resolved, id, region);
    const current = await getInstance(instanceCtx, id);
    const shape = String(current?.shape || "");
    if (!shape.endsWith(".Flex")) {
      return errorResponse(409, `此執行個體為固定規格（${shape || "未知"}），不支援調整 OCPU／記憶體。`);
    }
    const isA1 = shape === "VM.Standard.A1.Flex";
    const maxOcpus = isA1 ? A1_MAX_OCPUS : 64;
    const maxMemory = isA1 ? A1_MAX_MEMORY_GB : 1024;

    const ocpus = rawOcpus !== undefined ? Number(rawOcpus) : Number(current?.shapeConfig?.ocpus || 1);
    const memoryInGBs = rawMemory !== undefined ? Number(rawMemory) : Number(current?.shapeConfig?.memoryInGBs || 1);
    if (!Number.isInteger(ocpus) || ocpus < 1 || ocpus > maxOcpus) {
      return errorResponse(400, `OCPU 數須為 1–${maxOcpus}`);
    }
    if (!Number.isInteger(memoryInGBs) || memoryInGBs < 1 || memoryInGBs > maxMemory) {
      return errorResponse(400, `記憶體須為 1–${maxMemory} GB`);
    }

    await updateInstance(instanceCtx, id, { shapeConfig: { ocpus, memoryInGBs } });
    try {
      await appendOperationLog(env.DB, {
        action: "update-spec",
        ociAccountId: Number(instanceCtx.account.id),
        instanceId: id,
        displayName: String(current?.displayName || ""),
        region: instanceCtx.region,
        status: "success",
        detail: { shape, ocpus, memory_in_gbs: memoryInGBs },
      });
    } catch {
      // 稽核日誌失敗不影響操作結果
    }
    return jsonResponse({ ok: true, shape, ocpus, memoryInGBs });
  } catch (error) {
    const httpError = toHttpError(error);
    return errorResponse(
      httpError.status,
      httpError.status === 500 ? ociFailureMessage(error) : httpError.body.error,
    );
  }
}
