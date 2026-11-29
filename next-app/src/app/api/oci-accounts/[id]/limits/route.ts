// GET /api/oci-accounts/[id]/limits：配額查詢（Limits）。
// query: region?, service?（未指定時掃描 compute 與前幾個服務）
import { errorResponse, jsonResponse } from "@/server/utils/http.js";
import { resolveOciAccount, toOciAccountHttpError } from "@/server/utils/oci-account.js";
import { queryLimits } from "@/server/utils/oci-observability.js";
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
  const service = (query.get("service") || "").trim();

  try {
    const { ociAccount, privateKeyPem } = await resolveOciAccount(env, accountId, {
      region: region || undefined,
    });
    const result = await queryLimits(
      { account: ociAccount, privateKeyPem },
      { region: ociAccount.region, service: service || undefined },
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
