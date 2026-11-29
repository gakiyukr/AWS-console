// GET /api/boot-volumes：列出 OCI 引導卷（含所屬執行個體與掛載狀態）。
// query: account_id?, region?
import { errorResponse, jsonResponse } from "@/server/utils/http.js";
import { resolveOciAccount, toOciAccountHttpError } from "@/server/utils/oci-account.js";
import { listBootVolumes, listBootVolumeAttachments } from "@/server/utils/oci-compute.js";
import { ociFailureMessage } from "@/server/utils/oci-error.js";
import { getEnv } from "@/server/env";
import { requireApiSession } from "@/server/api-guard";

export async function GET(request: Request): Promise<Response> {
  const denied = await requireApiSession(request);
  if (denied) return denied;
  const env = await getEnv();
  const query = new URL(request.url).searchParams;
  const accountId = query.get("account_id") || "";
  const region = query.get("region") || "";

  try {
    const { ociAccount, privateKeyPem } = await resolveOciAccount(
      env,
      accountId || undefined,
      { region: region || undefined },
    );
    const ctx = { account: ociAccount, privateKeyPem };
    const { items } = await listBootVolumes(ctx);
    const attachments = await listBootVolumeAttachments(ctx);
    const attachedMap = new Map();
    for (const attachment of attachments) {
      if (attachment?.bootVolumeId && attachment?.instanceId) {
        attachedMap.set(String(attachment.bootVolumeId), String(attachment.instanceId));
      }
    }
    return jsonResponse({
      items: items
        .filter(item => item?.id)
        .map(item => ({
          id: String(item.id),
          name: String(item.displayName || item.id),
          sizeInGBs: Number(item.sizeInGBs || 0),
          vpusPerGB: Number(item.vpusPerGB || 0),
          state: String(item.lifecycleState || ""),
          availabilityDomain: String(item.availabilityDomain || ""),
          attachedInstanceId: attachedMap.get(String(item.id)) || null,
          timeCreated: item.timeCreated ? String(item.timeCreated) : null,
        })),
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
