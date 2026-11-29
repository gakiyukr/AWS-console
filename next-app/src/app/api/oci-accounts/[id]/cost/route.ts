// GET /api/oci-accounts/[id]/cost：成本／用量分析（Usage API）。
// query: region?, start, end（YYYY-MM-DD）, granularity（DAILY/MONTHLY）,
//        query_type（COST/USAGE）, report_type（COST_BY_SERVICE 等）
import { errorResponse, jsonResponse } from "@/server/utils/http.js";
import { resolveOciAccount, toOciAccountHttpError } from "@/server/utils/oci-account.js";
import { getCostAnalysis } from "@/server/utils/oci-observability.js";
import { ociFailureMessage } from "@/server/utils/oci-error.js";
import { getEnv } from "@/server/env";
import { requireApiSession } from "@/server/api-guard";

export async function GET(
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
  const query = new URL(request.url).searchParams;
  const region = (query.get("region") || "").trim();
  const start = (query.get("start") || "").trim();
  const end = (query.get("end") || "").trim();
  const granularity = (query.get("granularity") || "DAILY").trim();
  const queryType = (query.get("query_type") || "COST").trim();
  const reportType = (query.get("report_type") || "COST_BY_SERVICE").trim();
  if (!start || !end) {
    return errorResponse(400, "請提供 start 與 end 日期（YYYY-MM-DD）");
  }

  try {
    const { ociAccount, privateKeyPem } = await resolveOciAccount(env, accountId, {
      region: region || undefined,
    });
    const result = await getCostAnalysis(
      { account: ociAccount, privateKeyPem },
      {
        startDate: start,
        endDate: end,
        granularity,
        queryType,
        reportType,
        region: ociAccount.region,
      },
    );
    return jsonResponse(result);
  } catch (error) {
    const httpError = toOciAccountHttpError(error);
    return errorResponse(
      httpError.status,
      httpError.status === 500 ? ociFailureMessage(error) : httpError.body.error,
    );
  }
}
