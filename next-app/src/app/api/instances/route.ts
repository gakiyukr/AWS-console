// GET /api/instances：OCI 執行個體清單。
// 預設讀 D1 快取（oci_instance_cache，migration 0022），不打 OCI API；
// ?refresh=1 才即時呼叫 ListInstances（多區域並行）並整批回寫快取。
// 回應附 cachedAt（快取同步時間）與 cached 旗標，供前端顯示。
// region 參數：指定時只查該區域；未指定時查帳號所有已訂閱 READY 區域。
// 即刻查詢時的單台 IP 補齊：每台 2 個子請求（ListVnicAttachments + GetVnic）。
// 逐頁跟隨 opc-next-page（每區上限頁數），逐區替換快取：某區失敗或超過上限時
// 保留該區舊快取，不讓一次不完整的同步清空其他區域或歷史資料。
import { errorResponse, jsonResponse } from "@/server/utils/http.js";
import { validateInput } from "@/server/utils/validate.js";
import { resolveOciAccount, toOciAccountHttpError } from "@/server/utils/oci-account.js";
import { listAllInstances } from "@/server/utils/oci-compute.js";
import { getPrimaryVnic } from "@/server/utils/oci-network.js";
import { getAllInstanceAliases } from "@/server/utils/instance-aliases.js";
import { ociFailureMessage } from "@/server/utils/oci-error.js";
import {
  getOciInstancesCacheTime,
  listCachedOciInstances,
  listCachedOciRegions,
  replaceCachedOciInstances,
} from "@/server/utils/db.js";
import { readyOciRegions } from "@/server/utils/oci-regions.js";
import { getEnv } from "@/server/env";
import { requireApiSession } from "@/server/api-guard";

// 單一區域的同步上限：每區最多 10 頁、200 台；超過視為截斷，保留該區舊快取。
const MAX_PAGES_PER_REGION = 10;
const MAX_SYNC_INSTANCES_PER_REGION = 200;

type CachedRow = {
  id: string
  displayName: string
  lifecycleState: string
  shape: string
  region: string
  availabilityDomain: string
  timeCreated: string | null
  publicIp: string | null
  ipv6Address: string | null
  cachedAt?: string
};

export async function GET(request: Request): Promise<Response> {
  const denied = await requireApiSession(request);
  if (denied) return denied;
  const env = await getEnv();
  const query = new URL(request.url).searchParams;
  const accountId = query.get("account_id") ?? "";
  const regionParam = query.get("region") || "";
  const forceRefresh = query.get("refresh") === "1";
  if (accountId) {
    const validation = validateInput(accountId, undefined, "account_id");
    if (!validation.valid || !/^\d+$/.test(accountId)) {
      return errorResponse(400, "account_id 參數無效");
    }
  }

  const database = env.DB as D1Database;

  try {
    // 先解析帳號取得 id（同時驗證憑證設定與 regionParam 形狀，防 SSRF）；不觸發任何 OCI API。
    const { account, ociAccount: defaultOciAccount, privateKeyPem } = await resolveOciAccount(
      env,
      accountId || undefined,
      { region: regionParam || undefined },
    );
    const resolvedAccountId = Number(account.id);
    const aliasMap = await getAllInstanceAliases(database) as Record<string, { alias: string, notes: string }>;

    // 讀快取模式（預設）
    if (!forceRefresh) {
      const cachedAt = await getOciInstancesCacheTime(database, resolvedAccountId);
      // 快取為空（首次使用或新帳號）：自動同步一次
      if (cachedAt === null) {
        return await syncInstances({
          database,
          accountId: resolvedAccountId,
          defaultOciAccount,
          privateKeyPem,
          regionParam,
          aliasMap,
          triggeredBy: "empty-cache",
        });
      }
      const rows = await listCachedOciInstances(database, resolvedAccountId, { region: regionParam || undefined }) as CachedRow[];
      return jsonResponse({
        instances: attachAliases(rows, aliasMap),
        nextPage: null,
        region: regionParam || defaultOciAccount.region,
        cached: true,
        cachedAt,
      });
    }

    return await syncInstances({
      database,
      accountId: resolvedAccountId,
      defaultOciAccount,
      privateKeyPem,
      regionParam,
      aliasMap,
      triggeredBy: "manual",
    });
  } catch (error) {
    const httpError = toOciAccountHttpError(error);
    return errorResponse(httpError.status, httpError.status === 500 ? ociFailureMessage(error) : httpError.body.error);
  }
}

/** 為快取列補上 alias／notes（DB 內的使用者標記）。 */
function attachAliases(rows: CachedRow[], aliasMap: Record<string, { alias: string, notes: string }>) {
  return rows.map(row => ({
    ...row,
    alias: aliasMap[row.id]?.alias || null,
    notes: aliasMap[row.id]?.notes || null,
  }));
}

/** 即時同步：多區域並行 ListInstances → 補 IP → 整批回寫快取。 */
async function syncInstances({
  database,
  accountId,
  defaultOciAccount,
  privateKeyPem,
  regionParam,
  aliasMap,
  triggeredBy,
}: {
  database: D1Database
  accountId: number
  defaultOciAccount: { id: number, region: string, compartmentOcid: string }
  privateKeyPem: string
  regionParam: string
  aliasMap: Record<string, { alias: string, notes: string }>
  triggeredBy: string
}) {
  let regions: string[];
  if (regionParam) {
    regions = [regionParam];
  } else {
    const cached = readyOciRegions(await listCachedOciRegions(database, accountId)).map(item => item.region);
    regions = cached.length > 0 ? cached : [defaultOciAccount.region];
  }

  const settled = await Promise.allSettled(regions.map(async (region) => {
    const ctx = { account: { ...defaultOciAccount, region }, privateKeyPem };
    const result = await listAllInstances(ctx, { maxPages: MAX_PAGES_PER_REGION });
    return { region, ctx, ...result };
  }));

  const warnings: string[] = [];
  let firstError: unknown = null;
  const succeeded: Array<{
    region: string
    ctx: { account: { id: number, region: string, compartmentOcid: string }, privateKeyPem: string }
    items: Array<Record<string, unknown>>
  }> = [];
  settled.forEach((outcome, index) => {
    const region = regions[index];
    if (outcome.status === "rejected") {
      firstError ??= outcome.reason;
      warnings.push(`區域 ${region} 清單取得失敗，保留該區舊快取：${ociFailureMessage(outcome.reason)}`);
      return;
    }
    const { ctx, items, truncated } = outcome.value;
    if (truncated || items.length > MAX_SYNC_INSTANCES_PER_REGION) {
      warnings.push(`區域 ${region} 的執行個體超過同步上限（${MAX_PAGES_PER_REGION} 頁／${MAX_SYNC_INSTANCES_PER_REGION} 台），本次保留該區舊快取。`);
      return;
    }
    succeeded.push({ region, ctx, items: items as Array<Record<string, unknown>> });
  });

  // 全部區域都失敗時，把第一個錯誤往上拋（讓前端看到明確原因）
  if (succeeded.length === 0 && firstError) {
    throw firstError;
  }

  // 逐區替換：只清該區並寫回該區，其他區域與被跳過的區域維持原快取。
  for (const { region, ctx, items } of succeeded) {
    const enriched = await Promise.all(items.map(instance =>
      enrichInstance(instance, region, ctx, defaultOciAccount.compartmentOcid)));
    await replaceCachedOciInstances(database, accountId, enriched, { region });
  }

  // 回應以快取為準：成功區域剛寫入，失敗／截斷區域保留舊資料。
  const rows = await listCachedOciInstances(database, accountId, { region: regionParam || undefined }) as CachedRow[];
  const cachedAt = await getOciInstancesCacheTime(database, accountId);

  console.log("[oci instances] synced", {
    accountId,
    regions: regions.length,
    replacedRegions: succeeded.length,
    count: rows.length,
    triggeredBy,
  });

  return jsonResponse({
    instances: attachAliases(rows, aliasMap),
    nextPage: null,
    region: regions.length === 1 ? regions[0] : regions.join(","),
    cached: false,
    cachedAt,
    warnings: warnings.length > 0 ? warnings : undefined,
  });
}

/** 逐台補主要 VNIC 的公網 IP 與 IPv6；單台失敗不影響整批（IP 欄位留空）。 */
async function enrichInstance(
  instance: Record<string, unknown>,
  region: string,
  ctx: { account: { compartmentOcid: string }, privateKeyPem: string },
  compartmentOcid: string,
) {
  const base = {
    id: String(instance?.id || ""),
    displayName: String(instance?.displayName || ""),
    lifecycleState: String(instance?.lifecycleState || ""),
    shape: String(instance?.shape || ""),
    region,
    availabilityDomain: String(instance?.availabilityDomain || ""),
    timeCreated: instance?.timeCreated ? String(instance.timeCreated) : null,
    publicIp: null as string | null,
    ipv6Address: null as string | null,
  };
  try {
    const vnicInfo = await getPrimaryVnic(
      ctx as never,
      { instanceId: base.id, compartmentOcid: compartmentOcid || ctx.account.compartmentOcid },
    );
    if (vnicInfo) {
      base.publicIp = vnicInfo.vnic?.publicIp ? String(vnicInfo.vnic.publicIp) : null;
      // OCI GetVnic 的 ipv6Addresses 依官方規格為 string[]，同時相容物件形式兜底
      const v6List: unknown[] = Array.isArray(vnicInfo.vnic?.ipv6Addresses) ? vnicInfo.vnic.ipv6Addresses : [];
      const firstV6 = v6List
        .map(item => (typeof item === "string"
          ? item.trim()
          : String((item as { ipAddress?: string; address?: string } | null)?.ipAddress
            || (item as { ipAddress?: string; address?: string } | null)?.address
            || "").trim()))
        .find(Boolean);
      base.ipv6Address = firstV6 || null;
    }
  } catch {
    // IP 資訊取得失敗不中斷清單
  }
  return base;
}
