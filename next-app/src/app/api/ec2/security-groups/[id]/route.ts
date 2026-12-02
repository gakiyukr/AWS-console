import { resolveAwsAccount } from "@/server/utils/aws-account.js";
import { appendOperationLog } from "@/server/utils/db.js";
import { getEnv } from "@/server/env";
import { requireApiSession } from "@/server/api-guard";
import { errorResponse, jsonResponse, readJsonBody, toHttpError } from "@/server/utils/http.js";
import { validateInput } from "@/server/utils/validate.js";
import { deleteSecurityGroup, listSecurityGroups, validateSecurityGroupId } from "@/server/utils/aws-security-groups.js";

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const denied = await requireApiSession(request);
  if (denied) return denied;
  const env = await getEnv();
  const { id } = await params;
  if (!validateSecurityGroupId(id)) return errorResponse(400, "安全群組 ID 格式無效。");
  const body = await readJsonBody(request) as Record<string, unknown> | null;
  if (!body) return errorResponse(400, "請求內容必須是有效 JSON。");
  const region = typeof body.region === "string" ? body.region : "";
  const regionCheck = validateInput(region, "region", "地區");
  if (!regionCheck.valid) return errorResponse(400, regionCheck.error);
  try {
    const { account, awsEnv } = await resolveAwsAccount(env, body.accountId === undefined ? undefined : String(body.accountId));
    const groups = await listSecurityGroups(awsEnv, region);
    const group = groups.find((item) => item.groupId === id);
    if (!group) return errorResponse(404, "找不到指定的安全群組。");
    if (group.isDefault) return errorResponse(400, "無法刪除 VPC 的預設安全群組。");
    await deleteSecurityGroup(awsEnv, region, id);
    try {
      await appendOperationLog(env.DB, { action: "delete-security-group", awsAccountId: Number(account.id), region, status: "success", detail: { groupId: id, vpcId: group.vpcId } });
    } catch { /* 稽核失敗不影響 AWS 操作結果 */ }
    return jsonResponse({ success: true });
  } catch (error) {
    const mapped = toHttpError(error);
    return jsonResponse(mapped.body, { status: mapped.status });
  }
}
