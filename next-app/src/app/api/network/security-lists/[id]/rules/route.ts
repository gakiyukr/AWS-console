// POST /api/network/security-lists/[id]/rules：新增單條入站/出站規則。
// DELETE /api/network/security-lists/[id]/rules：依索引刪除規則。
// body: { accountId?, region?, direction, protocol, cidr, targetType?, portMin?, portMax?, icmpType?, icmpCode?, stateless? }
import { errorResponse, jsonResponse, readJsonBody, toHttpError } from "@/server/utils/http.js";
import { validateInput } from "@/server/utils/validate.js";
import { resolveOciAccount } from "@/server/utils/oci-account.js";
import { addSecurityRule, editSecurityRuleByIndex, removeSecurityRuleByIndex } from "@/server/utils/oci-network.js";
import { ociFailureMessage } from "@/server/utils/oci-error.js";
import { appendOperationLog } from "@/server/utils/db.js";
import { getEnv } from "@/server/env";
import { requireApiSession } from "@/server/api-guard";

const MAX_BODY_BYTES = 10240;

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const denied = await requireApiSession(request);
  if (denied) return denied;
  const env = await getEnv();

  if (Number(request.headers.get("content-length") || 0) > MAX_BODY_BYTES) {
    return errorResponse(413, "請求內容過大。");
  }
  const { id } = await params;
  const idValidation = validateInput(id, "ocid", "安全清單 OCID");
  if (!idValidation.valid) {
    return errorResponse(400, idValidation.error);
  }
  const body = /** @type {Record<string, unknown>} */ (await readJsonBody(request)) ?? {};
  const accountId = typeof body.accountId === "string" || typeof body.accountId === "number"
    ? String(body.accountId)
    : "";
  const region = typeof body.region === "string" ? body.region.trim() : "";
  const direction = body.direction === "egress" ? "egress" : "ingress";
  if (!body.protocol || !body.cidr) {
    return errorResponse(400, "請提供 protocol 與 cidr");
  }

  try {
    const { ociAccount, privateKeyPem } = await resolveOciAccount(
      env,
      accountId || undefined,
      { region: region || undefined },
    );
    const ctx = { account: ociAccount, privateKeyPem };
    const result = await addSecurityRule(ctx, id, {
      direction,
      targetType: body.targetType,
      protocol: body.protocol,
      cidr: body.cidr,
      portMin: body.portMin,
      portMax: body.portMax,
      icmpType: body.icmpType,
      icmpCode: body.icmpCode,
      stateless: body.stateless,
    });
    try {
      await appendOperationLog(env.DB, {
        action: "security-rule-add",
        ociAccountId: Number(ociAccount.id),
        instanceId: id,
        region: ociAccount.region,
        status: "success",
        detail: { direction, protocol: body.protocol, cidr: body.cidr, added: result.added },
      });
    } catch {
      // 稽核日誌失敗不影響操作結果
    }
    return jsonResponse(result);
  } catch (error) {
    const httpError = toHttpError(error);
    return errorResponse(
      httpError.status,
      httpError.status === 500 ? ociFailureMessage(error) : httpError.body.error,
    );
  }
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const denied = await requireApiSession(request);
  if (denied) return denied;
  const env = await getEnv();
  if (Number(request.headers.get("content-length") || 0) > MAX_BODY_BYTES) return errorResponse(413, "請求內容過大。");
  const { id } = await params;
  const idValidation = validateInput(id, "ocid", "安全清單 OCID");
  if (!idValidation.valid) return errorResponse(400, idValidation.error);
  const body = /** @type {Record<string, unknown>} */ (await readJsonBody(request)) ?? {};
  if (body.direction !== "ingress" && body.direction !== "egress") return errorResponse(400, "規則方向無效");
  const direction = body.direction;
  const index = Number(body.index);
  if (!Number.isInteger(index) || index < 0) return errorResponse(400, "規則索引無效");
  if (typeof body.protocol !== "string" || typeof body.cidr !== "string" || !body.protocol || !body.cidr) return errorResponse(400, "請提供 protocol 與 cidr");
  const accountId = typeof body.accountId === "string" || typeof body.accountId === "number" ? String(body.accountId) : "";
  const region = typeof body.region === "string" ? body.region.trim() : "";
  try {
    const { ociAccount, privateKeyPem } = await resolveOciAccount(env, accountId || undefined, { region: region || undefined });
    await editSecurityRuleByIndex({ account: ociAccount, privateKeyPem }, id, direction, index, {
      protocol: body.protocol, cidr: body.cidr, targetType: body.targetType, portMin: body.portMin, portMax: body.portMax,
      icmpType: body.icmpType, icmpCode: body.icmpCode, stateless: body.stateless,
    });
    try {
      await appendOperationLog(env.DB, { action: "security-rule-edit", ociAccountId: Number(ociAccount.id), instanceId: id, region: ociAccount.region, status: "success", detail: { direction, index, protocol: body.protocol, cidr: body.cidr } });
    } catch {
      // 稽核日誌失敗不影響操作結果
    }
    return jsonResponse({ ok: true });
  } catch (error) {
    const httpError = toHttpError(error);
    return errorResponse(httpError.status, httpError.status === 500 ? ociFailureMessage(error) : httpError.body.error);
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const denied = await requireApiSession(request);
  if (denied) return denied;
  const env = await getEnv();
  const { id } = await params;
  const idValidation = validateInput(id, "ocid", "安全清單 OCID");
  if (!idValidation.valid) {
    return errorResponse(400, idValidation.error);
  }
  const body = /** @type {Record<string, unknown>} */ (await readJsonBody(request)) ?? {};
  const accountId = typeof body.accountId === "string" || typeof body.accountId === "number"
    ? String(body.accountId)
    : "";
  const region = typeof body.region === "string" ? body.region.trim() : "";
  const direction = body.direction === "egress" ? "egress" : "ingress";
  const index = Number(body.index);
  if (!Number.isInteger(index) || index < 0) {
    return errorResponse(400, "規則索引無效");
  }

  try {
    const { ociAccount, privateKeyPem } = await resolveOciAccount(
      env,
      accountId || undefined,
      { region: region || undefined },
    );
    await removeSecurityRuleByIndex({ account: ociAccount, privateKeyPem }, id, direction, index);
    try {
      await appendOperationLog(env.DB, {
        action: "security-rule-remove",
        ociAccountId: Number(ociAccount.id),
        instanceId: id,
        region: ociAccount.region,
        status: "success",
        detail: { direction, index },
      });
    } catch {
      // 稽核日誌失敗不影響操作結果
    }
    return jsonResponse({ ok: true });
  } catch (error) {
    const httpError = toHttpError(error);
    return errorResponse(
      httpError.status,
      httpError.status === 500 ? ociFailureMessage(error) : httpError.body.error,
    );
  }
}
