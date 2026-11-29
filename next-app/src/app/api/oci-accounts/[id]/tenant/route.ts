// GET /api/oci-accounts/[id]/tenant：租戶總覽（tenancy 資訊、IAM 使用者、訂閱區域）。
// query: region?
import { errorResponse, jsonResponse } from "@/server/utils/http.js";
import { resolveOciAccount, toOciAccountHttpError } from "@/server/utils/oci-account.js";
import { getTenancy, listIamUsers } from "@/server/utils/oci-identity.js";
import { listRegionSubscriptions, sortOciRegions } from "@/server/utils/oci-regions.js";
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
  const region = (new URL(request.url).searchParams.get("region") || "").trim();

  try {
    const { ociAccount, privateKeyPem } = await resolveOciAccount(env, accountId, {
      region: region || undefined,
    });
    const ctx = { account: ociAccount, privateKeyPem };
    const [tenancy, users, regions] = await Promise.all([
      getTenancy(ctx).catch(() => null),
      listIamUsers(ctx).catch(() => []),
      listRegionSubscriptions(ctx).catch(() => []),
    ]);
    return jsonResponse({
      tenancy: {
        id: String(tenancy?.id || ociAccount.tenancyOcid),
        name: String(tenancy?.name || ""),
        description: String(tenancy?.description || ""),
        homeRegionKey: String(tenancy?.homeRegionKey || ""),
      },
      users,
      regions: sortOciRegions(regions),
      region: ociAccount.region,
    });
  } catch (error) {
    const httpError = toOciAccountHttpError(error);
    return errorResponse(
      httpError.status,
      httpError.status === 500 ? ociFailureMessage(error) : httpError.body.error,
    );
  }
}
