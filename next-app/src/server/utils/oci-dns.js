// OCI 執行個體換 IP 後的 Cloudflare DNS 同步。
// 重用 DDNS 後台已登錄的域名與加密 Token（ddns_domains）：
// FQDN 的 zone 必須是已登錄域名之一，否則提示先到「設定 → DDNS」加入。
// 記錄一律 DNS-only（proxied 由呼叫端明確開啟時例外）。
import { decryptDdnsToken } from "./credential-crypto.js";
import { OciApiError } from "./oci-error.js";

const CF_API_BASE = "https://api.cloudflare.com/client/v4";

/** 找出 FQDN 所屬的已登錄域名（最長後綴匹配）。 */
async function findZoneForRecord(db, fqdn) {
  const { results } = await db
    .prepare(`SELECT id, zone_name AS zoneName, zone_id AS zoneId,
        token_ciphertext AS tokenCiphertext, token_iv AS tokenIv
      FROM ddns_domains`)
    .all();
  const lower = fqdn.toLowerCase();
  let best = null;
  for (const row of results) {
    const zone = String(row.zoneName || "").toLowerCase();
    if (!zone) continue;
    if (lower === zone || lower.endsWith(`.${zone}`)) {
      if (!best || zone.length > String(best.zoneName).length) {
        best = row;
      }
    }
  }
  return best;
}

/** 統一呼叫 CF API：非 success 一律拋錯並帶 errors 摘要。 */
async function cfRequest(fetchImpl, token, path, init) {
  const response = await fetchImpl(`${CF_API_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(init?.headers || {}),
    },
  });
  const payload = await response.json().catch(() => null);
  if (!payload?.success) {
    const detail = (payload?.errors || []).map(error => error.message).join("; ")
      || `HTTP ${response.status}`;
    throw new OciApiError(`Cloudflare API 錯誤：${detail}`, 502);
  }
  return payload.result;
}

/**
 * 將執行個體目前 IP 同步到指定的 Cloudflare 記錄（不存在則建立）。
 * IPv4 建 A 記錄、IPv6 建 AAAA 記錄；同名多筆記錄時更新第一筆。
 * @param {{ DB: D1Database, CREDENTIAL_ENCRYPTION_KEY?: string }} env
 * @param {string} record 完整 FQDN（如 host.example.com）
 * @param {string} ip 目前公網 IP
 * @param {{ proxied?: boolean, fetchImpl?: typeof fetch }} [options]
 * @returns {Promise<{ action: "created" | "updated", record: string, ip: string, zoneName: string, proxied: boolean }>}
 */
export async function syncOciInstanceDns(env, record, ip, options = {}) {
  const { proxied = false, fetchImpl = fetch } = options;
  const name = String(record || "").trim().toLowerCase();
  if (!name || !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(name)) {
    throw new OciApiError("DNS 記錄名稱格式無效（需為完整 FQDN，如 host.example.com）", 400);
  }
  const address = String(ip || "").trim();
  if (!address) {
    throw new OciApiError("沒有可同步的 IP 位址", 409);
  }
  if (!env?.CREDENTIAL_ENCRYPTION_KEY) {
    throw new OciApiError("伺服器尚未設定憑證加密主金鑰", 503);
  }

  const zone = await findZoneForRecord(env.DB, name);
  if (!zone) {
    const guessedZone = name.split(".").slice(-2).join(".");
    throw new OciApiError(
      `找不到「${guessedZone}」的 DDNS 域名設定。請先在「設定 → DDNS 域名」加入該域名與可寫 DNS 的 Token。`,
      400,
    );
  }
  const token = await decryptDdnsToken(
    { tokenCiphertext: zone.tokenCiphertext, tokenIv: zone.tokenIv },
    env.CREDENTIAL_ENCRYPTION_KEY,
  );

  const type = address.includes(":") ? "AAAA" : "A";
  const existing = await cfRequest(
    fetchImpl,
    token,
    `/zones/${zone.zoneId}/dns_records?type=${type}&name=${encodeURIComponent(name)}`,
    {},
  );
  const recordRow = Array.isArray(existing) ? existing[0] : null;

  if (recordRow) {
    await cfRequest(fetchImpl, token, `/zones/${zone.zoneId}/dns_records/${recordRow.id}`, {
      method: "PATCH",
      body: JSON.stringify({ content: address, proxied, ttl: proxied ? 1 : 60 }),
    });
    return { action: "updated", record: name, ip: address, zoneName: zone.zoneName, proxied };
  }

  await cfRequest(fetchImpl, token, `/zones/${zone.zoneId}/dns_records`, {
    method: "POST",
    body: JSON.stringify({
      type,
      name,
      content: address,
      proxied,
      ttl: proxied ? 1 : 60,
    }),
  });
  return { action: "created", record: name, ip: address, zoneName: zone.zoneName, proxied };
}
