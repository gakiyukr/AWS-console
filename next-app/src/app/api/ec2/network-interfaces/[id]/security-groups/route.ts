import { resolveAwsAccount } from "@/server/utils/aws-account.js";
import { appendOperationLog } from "@/server/utils/db.js";
import { getEnv } from "@/server/env";
import { requireApiSession } from "@/server/api-guard";
import { errorResponse, jsonResponse, readJsonBody, toHttpError } from "@/server/utils/http.js";
import { validateInput } from "@/server/utils/validate.js";
import {
  NetworkInterfaceInputError,
  replaceNetworkInterfaceGroups,
  validateNetworkInterfaceId,
  validateNetworkInterfaceGroupIds,
} from "@/server/utils/aws-network-interfaces.js";

export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const denied = await requireApiSession(request);
  if (denied) return denied;
  const env = await getEnv();
  const { id } = await params;
  if (!validateNetworkInterfaceId(id)) return errorResponse(400, "網路介面 ID 格式無效。");
  const body = await readJsonBody(request) as Record<string, unknown> | null;
  if (!body) return errorResponse(400, "請求內容必須是有效 JSON。");
  const region = typeof body.region === "string" ? body.region : "";
  const regionCheck = validateInput(region, "region", "地區");
  if (!regionCheck.valid) return errorResponse(400, regionCheck.error);
  try { validateNetworkInterfaceGroupIds(body.groupIds); }
  catch (error) {
    if (error instanceof NetworkInterfaceInputError) return errorResponse(400, error.message);
    throw error;
  }
  try {
    const { account, awsEnv } = await resolveAwsAccount(env, body.accountId === undefined ? undefined : String(body.accountId));
    const result = await replaceNetworkInterfaceGroups(awsEnv, region, id, body.groupIds as string[]);
    try {
      await appendOperationLog(env.DB, {
        action: "replace-network-interface-security-groups",
        awsAccountId: Number(account.id),
        status: "success",
        detail: { region, networkInterfaceId: id, groupIds: result.groupIds },
      });
    } catch { /* 稽核失敗不影響 AWS 操作結果 */ }
    return jsonResponse({ interface: result });
  } catch (error) {
    const mapped = toHttpError(error);
    return jsonResponse(mapped.body, { status: mapped.status });
  }
}
