// GET /api/instances/oci-cidrs：OCI 官方公布之指定區域公網 IP 網段清單。
// 供換 IP 對話框選擇目標網段（伺服端快取 1 小時）。
// query: region（必填）, account_id（僅用於驗證登入後直接查靜態清單，無需帳號）
import { errorResponse, jsonResponse } from "@/server/utils/http.js";
import { fetchRegionCidrs } from "@/server/utils/oci-cidr.js";
import { validateInput } from "@/server/utils/validate.js";
import { getEnv } from "@/server/env";
import { requireApiSession } from "@/server/api-guard";

export async function GET(request: Request): Promise<Response> {
  const denied = await requireApiSession(request);
  if (denied) return denied;
  await getEnv();

  const region = (new URL(request.url).searchParams.get("region") || "").trim();
  const validation = validateInput(region, "region", "region");
  if (!validation.valid) {
    return errorResponse(400, "region 參數格式無效");
  }
  try {
    const result = await fetchRegionCidrs(region);
    return jsonResponse(result);
  } catch (error) {
    let statusCode: number | null = null;
    if (error && typeof error === "object" && "statusCode" in error && typeof error.statusCode === "number") {
      statusCode = error.statusCode;
    }
    return errorResponse(
      statusCode !== null ? statusCode : 500,
      error instanceof Error ? error.message : "取得 OCI 網段清單失敗",
    );
  }
}
