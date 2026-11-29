// POST /api/instances/[id]/dns：把執行個體目前公網 IP 同步到 Cloudflare 記錄。
// 域名與加密 Token 沿用「設定 → DDNS」已登錄資料（ddns_domains）。
// body: { accountId?, region?, record, proxied? }
import { errorResponse, jsonResponse, readJsonBody, toHttpError } from "@/server/utils/http.js";
import { validateInput } from "@/server/utils/validate.js";
import { resolveOciAccount } from "@/server/utils/oci-account.js";
import { resolveInstanceContext } from "@/server/utils/oci-regions.js";
import { getInstance } from "@/server/utils/oci-compute.js";
import { getPrimaryVnic } from "@/server/utils/oci-network.js";
import { syncOciInstanceDns } from "@/server/utils/oci-dns.js";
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
  const record = typeof body.record === "string" ? body.record.trim().toLowerCase() : "";
  const proxied = body.proxied === true;
  if (!record) {
    return errorResponse(400, "請填寫要同步的 DNS 記錄名稱（完整 FQDN）");
  }

  try {
    const resolved = await resolveOciAccount(env, accountId || undefined, { region: region || undefined });
    const instanceCtx = await resolveInstanceContext(env, resolved, id, region);
    const instance = await getInstance(instanceCtx, id);
    const displayName = String(instance?.displayName || "");
    const vnicInfo = await getPrimaryVnic(instanceCtx, {
      instanceId: id,
      compartmentOcid: instanceCtx.account.compartmentOcid,
    });
    const ip = String(vnicInfo?.vnic?.publicIp || "");
    if (!ip) {
      return errorResponse(409, "執行個體沒有公網 IP，無法同步 DNS。");
    }
    const result = await syncOciInstanceDns(env, record, ip, { proxied });
    try {
      await appendOperationLog(env.DB, {
        action: "oci-dns-sync",
        ociAccountId: Number(instanceCtx.account.id),
        instanceId: id,
        displayName,
        region: instanceCtx.region,
        status: "success",
        detail: { record, ip, action: result.action, proxied },
      });
    } catch {
      // 稽核日誌失敗不影響操作結果
    }
    return jsonResponse(result);
  } catch (error) {
    const httpError = toHttpError(error);
    return errorResponse(
      httpError.status,
      httpError.status === 500 ? ociFailureMessage(error) : httpError.body.error,
    );
  }
}
