// GET /api/instances/create-options：聚合建機選項（AD／shape／VCN＋子網）。
// 子請求數：AD(1) + shapes(1) + VCN(1) + 每 VCN 子網(1)，遠低於 50 上限。
import { errorResponse, jsonResponse } from "@/server/utils/http.js";
import { validateInput } from "@/server/utils/validate.js";
import { resolveOciAccount, toOciAccountHttpError } from "@/server/utils/oci-account.js";
import { listCreateOptions } from "@/server/utils/oci-launch.js";
import { listCompartments } from "@/server/utils/oci-identity.js";
import { ociFailureMessage } from "@/server/utils/oci-error.js";
import { getEnv } from "@/server/env";
import { requireApiSession } from "@/server/api-guard";

export async function GET(request: Request): Promise<Response> {
  const denied = await requireApiSession(request);
  if (denied) return denied;
  const env = await getEnv();
  const query = new URL(request.url).searchParams;
  const accountId = query.get("account_id") ?? "";
  // 多區域：region 覆蓋帳號預設操作區域，AD／shape／VCN 隨之切換
  const region = query.get("region") || "";
  if (accountId) {
    const validation = validateInput(accountId, undefined, "account_id");
    if (!validation.valid || !/^\d+$/.test(accountId)) {
      return errorResponse(400, "account_id 參數無效");
    }
  }

  try {
    const { ociAccount, privateKeyPem } = await resolveOciAccount(env, accountId || undefined, { region: region || undefined });
    // compartment 清單讀取失敗不阻擋建機（回退帳號預設 compartment）
    const [options, compartments] = await Promise.all([
      listCreateOptions({ account: ociAccount, privateKeyPem }),
      listCompartments({ account: ociAccount, privateKeyPem }).catch(() => []),
    ]);
    return jsonResponse({
      ...options,
      compartments,
      compartmentOcid: ociAccount.compartmentOcid,
      region: ociAccount.region,
    });
  } catch (error) {
    // 記錄 OCI 原始錯誤（代碼／狀態／訊息），Dashboard Workers Logs 可查
    const diag = error as { ociCode?: string, statusCode?: number };
    console.error("[oci create-options] failed", {
      accountId: accountId || "default",
      region: region || "default",
      message: error instanceof Error ? error.message : String(error),
      ociCode: diag?.ociCode ?? null,
      status: diag?.statusCode ?? null,
      stack: error instanceof Error ? error.stack ?? null : null,
    });
    const httpError = toOciAccountHttpError(error);
    // 暫時把 OCI 原始錯誤碼附在訊息尾端，方便從瀏覽器直接看到根因
    const diagInfo = error as { ociCode?: string, statusCode?: number };
    const baseMessage = httpError.status === 500 ? ociFailureMessage(error) : httpError.body.error;
    const suffix = diagInfo?.ociCode ? `（OCI: ${diagInfo.ociCode} / HTTP ${diagInfo.statusCode ?? "-"}）` : "";
    return errorResponse(httpError.status, `${baseMessage}${suffix}`);
  }
}
