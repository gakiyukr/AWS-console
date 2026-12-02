import { resolveAwsAccount } from "@/server/utils/aws-account.js";
import { errorResponse, jsonResponse, readJsonBody, toHttpError } from "@/server/utils/http.js";
import { appendOperationLog } from "@/server/utils/db.js";
import { getEnv } from "@/server/env";
import { requireApiSession } from "@/server/api-guard";
import { validateInput } from "@/server/utils/validate.js";
import { createSecurityGroup, listSecurityGroups } from "@/server/utils/aws-security-groups.js";

export async function GET(request: Request): Promise<Response> {
  const denied = await requireApiSession(request);
  if (denied) return denied;
  const env = await getEnv();
  const query = new URL(request.url).searchParams;
  const region = query.get("region") ?? "";
  const vpcId = query.get("vpc_id") ?? "";
  const regionCheck = validateInput(region, "region", "地區");
  if (!regionCheck.valid) return errorResponse(400, regionCheck.error);
  if (vpcId) {
    const vpcCheck = validateInput(vpcId, "vpcId", "VPC ID");
    if (!vpcCheck.valid) return errorResponse(400, vpcCheck.error);
  }
  try {
    const { awsEnv } = await resolveAwsAccount(env, query.get("account_id"));
    return jsonResponse({ groups: await listSecurityGroups(awsEnv, region, vpcId || undefined) });
  } catch (error) {
    const mapped = toHttpError(error);
    return jsonResponse(mapped.body, { status: mapped.status });
  }
}

export async function POST(request: Request): Promise<Response> {
  const denied = await requireApiSession(request);
  if (denied) return denied;
  const env = await getEnv();
  const body = await readJsonBody(request) as Record<string, unknown> | null;
  if (!body) return errorResponse(400, "請求內容必須是有效 JSON。");
  const accountId = body.accountId === undefined ? undefined : String(body.accountId);
  const region = typeof body.region === "string" ? body.region : "";
  const vpcId = typeof body.vpcId === "string" ? body.vpcId : "";
  const name = typeof body.name === "string" ? body.name : "";
  const description = typeof body.description === "string" ? body.description : "";
  for (const [value, type, label] of [[region, "region", "地區"], [vpcId, "vpcId", "VPC ID"], [name, undefined, "群組名稱"], [description, undefined, "描述"]] as const) {
    const check = validateInput(value, type, label);
    if (!check.valid) return errorResponse(400, check.error);
  }
  if (name.length > 255 || description.length > 255) return errorResponse(400, "群組名稱與描述最多 255 個字元。");
  try {
    const { account, awsEnv } = await resolveAwsAccount(env, accountId);
    const group = await createSecurityGroup(awsEnv, region, { vpcId, name, description });
    try {
      await appendOperationLog(env.DB, { action: "create-security-group", awsAccountId: Number(account.id), region, status: "success", detail: { groupId: group.groupId, vpcId } });
    } catch { /* 稽核失敗不影響 AWS 操作結果 */ }
    return jsonResponse({ group });
  } catch (error) {
    const mapped = toHttpError(error);
    return jsonResponse(mapped.body, { status: mapped.status });
  }
}
