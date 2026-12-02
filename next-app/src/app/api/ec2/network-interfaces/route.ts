import { resolveAwsAccount } from "@/server/utils/aws-account.js";
import { errorResponse, jsonResponse, toHttpError } from "@/server/utils/http.js";
import { getEnv } from "@/server/env";
import { requireApiSession } from "@/server/api-guard";
import { validateInput } from "@/server/utils/validate.js";
import { listNetworkInterfaces } from "@/server/utils/aws-network-interfaces.js";

export async function GET(request: Request): Promise<Response> {
  const denied = await requireApiSession(request);
  if (denied) return denied;
  const env = await getEnv();
  const query = new URL(request.url).searchParams;
  const region = query.get("region") ?? "";
  const vpcId = query.get("vpc_id") ?? "";
  const regionCheck = validateInput(region, "region", "地區");
  if (!regionCheck.valid) return errorResponse(400, regionCheck.error);
  const vpcCheck = validateInput(vpcId, "vpcId", "VPC ID");
  if (!vpcCheck.valid) return errorResponse(400, vpcCheck.error);
  try {
    const { awsEnv } = await resolveAwsAccount(env, query.get("account_id"));
    return jsonResponse({ interfaces: await listNetworkInterfaces(awsEnv, region, vpcId) });
  } catch (error) {
    const mapped = toHttpError(error);
    return jsonResponse(mapped.body, { status: mapped.status });
  }
}
