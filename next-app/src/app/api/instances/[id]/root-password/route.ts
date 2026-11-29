// POST /api/instances/[id]/root-password：透過 Cloud Agent Run Command
// 重置執行個體 root 密碼並啟用 SSH 密碼登入（SSE 進度）。
// 需執行個體已啟用 Oracle Cloud Agent 的 Compute Instance Run Command 外掛。
// body: { accountId?, region?, password }
import { errorResponse, readJsonBody, sseResponse, toHttpError } from "@/server/utils/http.js";
import { validateInput } from "@/server/utils/validate.js";
import { resolveOciAccount } from "@/server/utils/oci-account.js";
import { resolveInstanceContext } from "@/server/utils/oci-regions.js";
import { getInstance } from "@/server/utils/oci-compute.js";
import { setInstanceRootPassword } from "@/server/utils/oci-agent.js";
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
  const idValidation = validateInput(id, "instanceOcid", "執行個體 OCID");
  if (!idValidation.valid) {
    return errorResponse(400, idValidation.error);
  }
  const body = /** @type {Record<string, unknown>} */ (await readJsonBody(request)) ?? {};
  const accountId = typeof body.accountId === "string" || typeof body.accountId === "number"
    ? String(body.accountId)
    : "";
  const region = typeof body.region === "string" ? body.region.trim() : "";
  const password = typeof body.password === "string" ? body.password : "";
  if (!/^[A-Za-z0-9!@#$%^&*._+-]{8,64}$/.test(password)) {
    return errorResponse(400, "root 密碼只允許字母、數字與 !@#$%^&*._+-，長度 8-64");
  }

  let ctx;
  let displayName = "";
  try {
    const resolved = await resolveOciAccount(env, accountId || undefined, { region: region || undefined });
    const instanceCtx = await resolveInstanceContext(env, resolved, id, region);
    const instance = await getInstance(instanceCtx, id);
    displayName = String(instance?.displayName || "");
    if (String(instance?.lifecycleState || "") !== "RUNNING") {
      return errorResponse(409, "執行個體不在 Running 狀態，無法透過 Cloud Agent 重置密碼。");
    }
    ctx = { ...resolved, ociAccount: instanceCtx.account };
  } catch (error) {
    const httpError = toHttpError(error);
    return errorResponse(
      httpError.status,
      httpError.status === 500 ? ociFailureMessage(error) : httpError.body.error,
    );
  }

  return sseResponse(async (emit) => {
    try {
      await setInstanceRootPassword(
        { account: ctx.ociAccount, privateKeyPem: ctx.privateKeyPem },
        {
          instanceId: id,
          compartmentOcid: ctx.ociAccount.compartmentOcid,
          password,
          emit: ({ stage, message }: { stage: string; message: string }) => emit("progress", { stage, message }),
        },
      );
      emit("progress", { stage: "done", message: "root 密碼已更新" });
      emit("result", { ok: true, displayName });
      try {
        await appendOperationLog(env.DB, {
          action: "reset-root-password",
          ociAccountId: Number(ctx.account.id),
          instanceId: id,
          displayName,
          region: ctx.ociAccount.region,
          status: "success",
        });
      } catch {
        // 稽核日誌失敗不影響結果事件
      }
    } catch (error) {
      const message = ociFailureMessage(error);
      emit("error", { error: message });
      try {
        await appendOperationLog(env.DB, {
          action: "reset-root-password",
          ociAccountId: Number(ctx.account.id),
          instanceId: id,
          displayName,
          region: ctx.ociAccount.region,
          status: "failure",
          detail: message,
        });
      } catch {
        // 日誌寫入失敗不影響錯誤事件
      }
    }
  });
}
