// OCI 官方公網 IP 網段清單與 CIDR 比對。
// public_ip_ranges.json 由 Oracle 公布各區域對外 IP 段；換 IP 時可要求
// 新位址落在指定網段內（反覆重建臨時公網 IP 直到命中）。
import { OciApiError } from "./oci-error.js";

const PUBLIC_IP_RANGES_URL = "https://docs.oracle.com/iaas/tools/public_ip_ranges.json";
const CACHE_TTL_MS = 60 * 60 * 1000;

/** 模組級快取：同一 isolate 內避免每次換 IP 都抓一次清單。 */
const regionCache = new Map();

/** 清空網段快取（測試用）。 */
export function clearRegionCidrCache() {
  regionCache.clear();
}

/**
 * IPv4 字串 → 32 位無號整數；格式錯誤回 -1。
 * @param {string} ip
 * @returns {number}
 */
export function ipToLong(ip) {
  const parts = String(ip || "").trim().split(".");
  if (parts.length !== 4) return -1;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return -1;
    const octet = Number(part);
    if (octet > 255) return -1;
    value = value * 256 + octet;
  }
  return value;
}

/**
 * IPv4 是否落在任一 CIDR 內；清單為空視為不限制（回 true）。
 * @param {string} ip 如 "203.0.113.10"
 * @param {string[]} cidrList 如 ["203.0.113.0/24"]
 * @returns {boolean}
 */
export function ipInCidrs(ip, cidrList) {
  const list = Array.isArray(cidrList) ? cidrList : [];
  if (list.length === 0) return true;
  const value = ipToLong(ip);
  if (value < 0) return false;
  for (const cidr of list) {
    const [base, bitsRaw] = String(cidr || "").trim().split("/");
    const bits = Number(bitsRaw);
    const baseValue = ipToLong(base);
    if (baseValue < 0 || !Number.isInteger(bits) || bits < 0 || bits > 32) continue;
    // /0 的遮罩為 0；JS 位元運算為 32 位有號，需以 >>> 0 轉回無號比較
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    if (((value & mask) >>> 0) === ((baseValue & mask) >>> 0)) return true;
  }
  return false;
}

/**
 * 取得指定區域的 OCI 官方公網 IP 網段清單（含 1 小時快取）。
 * @param {string} region OCI region identifier（如 ap-tokyo-1）
 * @param {typeof fetch} [fetchImpl] 可注入 stub（測試用）
 * @returns {Promise<{ cidrs: string[], updatedAt: string }>}
 */
export async function fetchRegionCidrs(region, fetchImpl = fetch) {
  const key = String(region || "").trim().toLowerCase();
  if (!/^[a-z]{2}(?:-[a-z0-9]+)*-\d+$/.test(key)) {
    throw new OciApiError("region 參數格式無效", 400);
  }
  const cached = regionCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return { cidrs: cached.cidrs, updatedAt: cached.updatedAt };
  }

  let payload;
  try {
    const response = await fetchImpl(PUBLIC_IP_RANGES_URL, {
      headers: { accept: "application/json" },
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    payload = await response.json();
  } catch (error) {
    throw new OciApiError(`取得 OCI 網段清單失敗：${error?.message || "未知錯誤"}`, 502);
  }

  const hit = (Array.isArray(payload?.regions) ? payload.regions : [])
    .find(row => String(row?.region || "").toLowerCase() === key);
  const cidrs = (Array.isArray(hit?.cidrs) ? hit.cidrs : [])
    .map(row => String(row?.cidr || ""))
    .filter(Boolean);
  const updatedAt = String(payload?.last_updated_timestamp || "");

  regionCache.set(key, { cidrs, updatedAt, expiresAt: Date.now() + CACHE_TTL_MS });
  return { cidrs, updatedAt };
}
