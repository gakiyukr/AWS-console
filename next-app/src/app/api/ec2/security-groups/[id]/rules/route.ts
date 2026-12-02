import { resolveAwsAccount } from "@/server/utils/aws-account.js";
import { appendOperationLog } from "@/server/utils/db.js";
import { getEnv } from "@/server/env";
import { requireApiSession } from "@/server/api-guard";
import { errorResponse, jsonResponse, readJsonBody, toHttpError } from "@/server/utils/http.js";
import { validateInput } from "@/server/utils/validate.js";
import {
  addSecurityGroupRule,
  isSecurityGroupRuleId,
  listSecurityGroups,
  modifySecurityGroupRule,
  revokeSecurityGroupRule,
  SecurityGroupInputError,
  validateRuleInput,
  validateSecurityGroupId,
} from "@/server/utils/aws-security-groups.js";

async function runRuleMutation(request: Request, id: string, mode: "add" | "modify" | "delete"): Promise<Response> {
  const denied = await requireApiSession(request);
  if (denied) return denied;
  const env = await getEnv();
  if (!validateSecurityGroupId(id)) return errorResponse(400, "安全群組 ID 格式無效。");
  const body = await readJsonBody(request) as Record<string, unknown> | null;
  if (!body) return errorResponse(400, "請求內容必須是有效 JSON。");
  const region = typeof body.region === "string" ? body.region : "";
  const regionCheck = validateInput(region, "region", "地區");
  if (!regionCheck.valid) return errorResponse(400, regionCheck.error);
  if (mode !== "delete") {
    try { validateRuleInput(body, { requireRuleId: mode === "modify" }); }
    catch (error) { if (error instanceof SecurityGroupInputError) return errorResponse(400, error.message); throw error; }
  } else {
    if (body.direction !== "ingress" && body.direction !== "egress") return errorResponse(400, "方向必須是 ingress 或 egress。");
    if (!isSecurityGroupRuleId(body.ruleId)) return errorResponse(400, "規則 ID 格式無效。");
  }
  try {
    const { account, awsEnv } = await resolveAwsAccount(env, body.accountId === undefined ? undefined : String(body.accountId));
    const groups = await listSecurityGroups(awsEnv, region);
    const group = groups.find((item) => item.groupId === id);
    if (!group) return errorResponse(404, "找不到指定的安全群組。");
    if (mode === "modify" || mode === "delete") {
      const existing = group.rules.find((rule: { ruleId: string, direction: string, targetType?: string }) => rule.ruleId === body.ruleId);
      if (!existing || existing.direction !== body.direction) return errorResponse(404, "找不到屬於此安全群組與方向的規則。");
      if (mode === "modify" && existing.targetType !== body.targetType) return errorResponse(400, "編輯規則時不可變更目標類型。");
    }
    if (mode === "add") await addSecurityGroupRule(awsEnv, region, id, body as never);
    else if (mode === "modify") await modifySecurityGroupRule(awsEnv, region, id, body as never);
    else await revokeSecurityGroupRule(awsEnv, region, id, body.direction as "ingress" | "egress", body.ruleId as string);
    const action = mode === "add" ? "add-security-group-rule" : mode === "modify" ? "modify-security-group-rule" : "delete-security-group-rule";
    try {
      await appendOperationLog(env.DB, { action, awsAccountId: Number(account.id), region, status: "success", detail: { groupId: id, direction: body.direction, ruleId: body.ruleId || null, targetType: body.targetType || null } });
    } catch { /* 稽核失敗不影響 AWS 操作結果 */ }
    return jsonResponse({ success: true });
  } catch (error) {
    const mapped = toHttpError(error);
    return jsonResponse(mapped.body, { status: mapped.status });
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  return runRuleMutation(request, (await params).id, "add");
}

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  return runRuleMutation(request, (await params).id, "modify");
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  return runRuleMutation(request, (await params).id, "delete");
}
