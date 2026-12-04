import { isIP } from "node:net";
// OCI Network 呼叫：VNIC／公網 IP／IPv6 開通／Security List 防火牆。
// 長操作函式接受 emit（progress 事件推送）回呼，供 SSE 路由回報進度；
// 冪等性：每步先查詢確認，已完成的步驟直接跳過。
import { ociRequestJson, ociSignedFetch } from "./oci-request.js";
import { OciApiError } from "./oci-error.js";
import { ipInCidrs } from "./oci-cidr.js";

function request(ctx) {
  return (options) => ociRequestJson({ ...options, account: ctx.account, privateKeyPem: ctx.privateKeyPem });
}

// ─── VNIC 與 IP 解析 ────────────────────────────────────────

/**
 * 取得執行個體的主要 VNIC（第一個 ATTACHED 的掛載）。
 * @returns {Promise<{ vnicId: string, vnic: any }|null>} null 表示尚無掛載
 */
export async function getPrimaryVnic(ctx, { instanceId, compartmentOcid }) {
  const api = request(ctx);
  const attachments = await api({
    method: "GET",
    path: "/20160918/vnicAttachments",
    query: { compartmentId: compartmentOcid, instanceId },
  });
  const attached = (Array.isArray(attachments) ? attachments : [])
    .find(item => item?.lifecycleState === "ATTACHED" && item?.vnicId);
  if (!attached) {
    return null;
  }
  const vnic = await api({ method: "GET", path: `/20160918/vnics/${encodeURIComponent(attached.vnicId)}` });
  return { vnicId: attached.vnicId, vnic };
}

/**
 * 取得主要 private IP 的 OCID（CreatePublicIp 需 privateIpId）。
 */
export async function getPrimaryPrivateIpId(ctx, vnicId) {
  const api = request(ctx);
  const privateIps = await api({
    method: "GET",
    path: "/20160918/privateIps",
    query: { vnicId },
  });
  const primary = (Array.isArray(privateIps) ? privateIps : []).find(item => item?.isPrimary);
  return primary?.id || null;
}

// ─── 換 IP（ephemeral public IP 交換） ─────────────────────

/**
 * 刪除臨時公網 IP 並重建（同 private IP），取得新位址。
 * Reserved public IP 一律不動（刪除即是真釋放），以錯誤回絕。
 * cidrs 非空時要求新位址落在任一 CIDR 內，不符就刪掉重建（至多 8 次）。
 * @param {(progress: {stage: string, message: string}) => void} [emit] SSE 進度推送
 * @returns {Promise<{ previousIp: string | null, newIp: string, deleted: boolean, attempts: number }>}
 */
export async function rotateEphemeralPublicIp(ctx, { compartmentOcid, vnicId, emit, cidrs = [] }) {
  const api = request(ctx);

  const privateIpId = await getPrimaryPrivateIpId(ctx, vnicId);
  if (!privateIpId) {
    throw new OciApiError("找不到主要 private IP（VNIC 尚未就緒）", 409);
  }

  emit?.({ stage: "lookup", message: "查詢現有公網 IP…" });
  // getByPrivateIpId：無公網 IP 時 OCI 回 404，屬正常路徑
  let existing = null;
  try {
    existing = await api({
      method: "POST",
      path: "/20160918/publicIps/actions/getByPrivateIpId",
      body: { privateIpId },
    });
  } catch (error) {
    if (!(error instanceof OciApiError && error.statusCode === 404)) {
      throw error;
    }
  }

  let previousIp = null;
  if (existing?.id) {
    previousIp = String(existing.ipAddress || "");
    if (existing.lifetime === "RESERVED") {
      throw new OciApiError(
        `此執行個體使用 Reserved Public IP（${previousIp}）；保留 IP 刪除即真釋放，本操作一律不動作。如需更換請至 OCI 主控台處理。`,
        409,
      );
    }
    emit?.({ stage: "delete", message: `刪除臨時公網 IP ${previousIp}…` });
    await api({ method: "DELETE", path: `/20160918/publicIps/${encodeURIComponent(existing.id)}` });
  }

  const targetCidrs = Array.isArray(cidrs) ? cidrs.filter(Boolean).slice(0, 10) : [];
  const maxAttempts = targetCidrs.length > 0 ? 8 : 1;
  let lastIp = "";
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    emit?.({
      stage: "create",
      message: attempt > 1
        ? `配置新的臨時公網 IP（第 ${attempt}/${maxAttempts} 次，目標網段）…`
        : "配置新的臨時公網 IP…",
    });
    const created = await api({
      method: "POST",
      path: "/20160918/publicIps",
      body: {
        compartmentId: compartmentOcid,
        lifetime: "EPHEMERAL",
        privateIpId,
      },
    });
    const newIp = String(created?.ipAddress || "");
    if (!newIp) {
      throw new OciApiError("OCI 未回傳新的公網 IP 位址", 502);
    }
    lastIp = newIp;
    if (ipInCidrs(newIp, targetCidrs)) {
      return { previousIp, newIp, deleted: Boolean(existing?.id), attempts: attempt };
    }
    emit?.({
      stage: "retry",
      message: `新 IP ${newIp} 不在指定網段內，重新配置…`,
    });
    if (created?.id) {
      await api({ method: "DELETE", path: `/20160918/publicIps/${encodeURIComponent(created.id)}` });
      // 等待 OCI 釋放位址後再建立，避免 getByPrivateIpId 仍讀到舊資源
      await new Promise(resolve => setTimeout(resolve, 1200));
    }
  }
  throw new OciApiError(
    `重試 ${maxAttempts} 次仍未分配到指定網段（最後一次：${lastIp || "無"}）。可放寬網段或稍後再試。`,
    502,
  );
}

// ─── 保留 IP 綁定輔助 ──────────────────────────────────────

/** 取得指定 private IP 目前綁定的公網 IP；沒有回 null（OCI 回 404）。 */
export async function getPublicIpByPrivateIpId(ctx, privateIpId) {
  try {
    return await request(ctx)({
      method: "POST",
      path: "/20160918/publicIps/actions/getByPrivateIpId",
      body: { privateIpId },
    });
  } catch (error) {
    if (error instanceof OciApiError && error.statusCode === 404) {
      return null;
    }
    throw error;
  }
}

/**
 * 綁定保留 IP 前的準備：目標 private IP 若使用臨時公網 IP 先釋放，
 * 讓保留 IP 能接手同一入口；已綁其他保留 IP 時拒絕，避免誤釋放保留資源。
 * @param {{ account: object, privateKeyPem: string }} ctx
 * @param {{ privateIpId: string, targetReservedIpId?: string }} options
 * @returns {Promise<{ releasedIp: string | null }>}
 */
export async function releaseEphemeralForPrivateIp(ctx, { privateIpId, targetReservedIpId = "" }) {
  if (!privateIpId) {
    throw new OciApiError("缺少 private IP OCID", 400);
  }
  const existing = await getPublicIpByPrivateIpId(ctx, privateIpId);
  if (!existing?.id) {
    return { releasedIp: null };
  }
  if (existing.lifetime === "RESERVED") {
    if (targetReservedIpId && existing.id === targetReservedIpId) {
      return { releasedIp: null };
    }
    throw new OciApiError("此 private IP 已綁定其他保留公網 IP，請先解綁該保留 IP。", 409);
  }
  await request(ctx)({
    method: "DELETE",
    path: `/20160918/publicIps/${encodeURIComponent(existing.id)}`,
  });
  return { releasedIp: String(existing.ipAddress || "") };
}

// ─── IPv6 開通 ──────────────────────────────────────────────

/** 讀取 OCI Ipv6 資源位址欄位（官方為 ipAddress，相容舊測試的 address）。 */
function readIpv6Address(item) {
  return String(item?.ipAddress || item?.address || "");
}

/** 將 IPv6 /64（或前綴）正規化為 4 組 4 位小寫十六進位字串，用於無關前導零的集合比對。 */
function normalizeIpv6PrefixKey(cidr) {
  const [addressPart] = String(cidr || "").trim().split("/");
  if (!addressPart) return "";
  const hextets = expandIpv6Hextets(addressPart);
  if (hextets.length < 4 || hextets.slice(0, 4).some(Number.isNaN)) return "";
  return hextets.slice(0, 4).map(part => part.toString(16).padStart(4, "0")).join(":");
}

/** 將前 4 個 hextet 格式化為無前導零且符合 RFC 5952 的 /64 CIDR 字串。 */
function formatIpv6Subnet64(hextets) {
  const prefix = hextets.slice(0, 4);
  let end = prefix.length;
  while (end > 0 && prefix[end - 1] === 0) {
    end -= 1;
  }
  if (end === 0) return "::/64";
  return `${prefix.slice(0, end).map(part => part.toString(16)).join(":")}::/64`;
}

/**
 * 自 VCN /56 挑選未使用的 /64 前綴（更新第 4 個 hextet 的低位元組）。
 * @param {string[]} vcnCidrBlocks VCN 的 ipv6CidrBlocks
 * @param {string[]} usedCidrBlocks 子網既有的 ipv6CidrBlock 清單
 * @returns {string | null} 未使用的 /64（如 2603:c023:8000:100::/64），無 /56 回 null
 */
export function pickSubnetIpv6Cidr(vcnCidrBlocks, usedCidrBlocks) {
  const vcnCidr = (vcnCidrBlocks || []).find(cidr => String(cidr).endsWith("/56"));
  if (!vcnCidr) {
    return null;
  }
  const [addressPart] = vcnCidr.split("/");
  // ::/56 壓縮後 4 個 hextet 的高字節固定；展開成 4 個明確 hextet
  const hextets = expandIpv6Hextets(addressPart);
  if (hextets.length < 4 || hextets.slice(0, 4).some(Number.isNaN)) {
    return null;
  }
  const used = new Set((usedCidrBlocks || []).map(normalizeIpv6PrefixKey).filter(Boolean));
  const high = hextets[3] & 0xff00;
  for (let low = 0; low <= 0xff; low += 1) {
    const candidateHextets = [hextets[0], hextets[1], hextets[2], high | low];
    const key = candidateHextets.map(part => part.toString(16).padStart(4, "0")).join(":");
    if (!used.has(key)) {
      return formatIpv6Subnet64(candidateHextets);
    }
  }
  return null;
}

/** 展開 IPv6 位址的 :: 壓縮為 8 個 hextet（數值）。 */
function expandIpv6Hextets(address) {
  const [head, tail = ""] = address.split("::");
  const headParts = head ? head.split(":") : [];
  const tailParts = tail ? tail.split(":") : [];
  const missing = 8 - headParts.length - tailParts.length;
  const parts = [...headParts, ...Array(Math.max(0, missing)).fill("0"), ...tailParts];
  return parts.map(part => parseInt(part, 16));
}

/**
 * 更換 VNIC 的 IPv6 位址：刪除現有 IPv6 物件 → 重新指派（Oracle 自子網 /64 選新址）。
 * 若 VNIC 尚無任何 IPv6（或子網／VCN 未開通 IPv6），自動走 enableInstanceIpv6
 * 完整開通流程（＝首次指派）。
 * @param {{ account: object, privateKeyPem: string }} ctx
 * @param {{ compartmentOcid: string, vnicId: string, vnic?: object, emit?: Function }} options
 * @returns {Promise<{ previousIp: string, newIp: string, opened: boolean, warnings: string[] }>}
 */
export async function rotateInstanceIpv6(ctx, { compartmentOcid, vnicId, vnic, emit }) {
  const api = request(ctx);
  const warnings = [];

  // 列出現有 IPv6 物件（OCI 官方 REST 路徑為單數 /20160918/ipv6）
  emit?.({ stage: "list", message: "檢查 VNIC 現有的 IPv6 位址…" });
  const existing = await api({
    method: "GET",
    path: "/20160918/ipv6",
    query: { vnicId },
  });
  const existingV6 = (Array.isArray(existing) ? existing : []).filter(item => item?.id && readIpv6Address(item));

  if (existingV6.length === 0) {
    // 尚無 IPv6：視同首次開通（冪等六步流程）
    emit?.({ stage: "enable", message: "VNIC 尚無 IPv6，執行完整開通流程…" });
    const result = await enableInstanceIpv6(ctx, { compartmentOcid, vnicId, vnic, emit });
    return {
      previousIp: "",
      newIp: result.ipv6Address,
      opened: true,
      warnings: [...result.warnings, "原先未指派 IPv6，已執行首次開通。"],
    };
  }

  const previousIp = readIpv6Address(existingV6[0]);

  // 刪除現有 IPv6 物件（全部刪除後重新指派一個，確保拿到新位址）
  emit?.({ stage: "release", message: `釋放現有 IPv6 位址（${existingV6.length} 個）…` });
  for (const item of existingV6) {
    await api({
      method: "DELETE",
      path: `/20160918/ipv6/${encodeURIComponent(item.id)}`,
    });
  }

  // 重新指派（未指定 ipAddress，Oracle 自子網 /64 選新址）
  emit?.({ stage: "assign", message: "指派新的 IPv6 位址…" });
  const assigned = await api({
    method: "POST",
    path: "/20160918/ipv6",
    body: { vnicId },
  });
  const newIp = readIpv6Address(assigned);
  if (!newIp) {
    throw new OciApiError("IPv6 重新指派失敗（OCI 未回傳位址）", 502);
  }

  return { previousIp, newIp, opened: false, warnings };
}

/**
 * 一鍵開通 IPv6（完整序列，冪等）：
 * VCN /56 → 子網 /64 → IGW ::/0 路由 → 安全清單 → VNIC 指派。
 * @param {{ account: object, privateKeyPem: string }} ctx
 * @param {{ compartmentOcid: string, vnicId: string, vnic?: object, emit?: (progress: {stage: string, message: string}) => void }} options
 * @returns {Promise<{ ipv6Address: string, warnings: string[] }>}
 */
export async function enableInstanceIpv6(ctx, options) {
  // emit 以預設 no-op 解構：呼叫端（路由 SSE／建機流程）可省略
  const { compartmentOcid, vnicId, vnic, emit = () => {} } = options || {};
  const api = request(ctx);
  const warnings = [];

  const subnetId = String(vnic?.subnetId || "");
  if (!subnetId) {
    throw new OciApiError("VNIC 缺少 subnet 資訊，無法開通 IPv6", 409);
  }

  // 1. VCN 有無 IPv6 prefix（無則以 AddIpv6VcnCidr 申請 Oracle GUA /56；開了就不能關）
  emit?.({ stage: "vcn", message: "檢查 VCN 的 IPv6 CIDR…" });
  const subnet = await api({ method: "GET", path: `/20160918/subnets/${encodeURIComponent(subnetId)}` });
  const vcnId = String(subnet?.vcnId || "");
  if (!vcnId) {
    throw new OciApiError("子網缺少 vcnId 資訊", 409);
  }
  let vcn = await api({ method: "GET", path: `/20160918/vcns/${encodeURIComponent(vcnId)}` });
  if (!(Array.isArray(vcn?.ipv6CidrBlocks) && vcn.ipv6CidrBlocks.length > 0)) {
    emit?.({ stage: "vcn", message: "VCN 尚無 IPv6，指派 Oracle 提供的 /56 GUA…" });
    await api({
      method: "POST",
      path: `/20160918/vcns/${encodeURIComponent(vcnId)}/actions/addIpv6Cidr`,
      body: { isOracleGuaAllocationEnabled: true },
    });
    vcn = await pollVcnAvailable(api, vcnId);
    warnings.push("IPv6 於 VCN／子網層級開通後即無法關閉。");
  }
  const vcnCidrBlocks = Array.isArray(vcn?.ipv6CidrBlocks) ? vcn.ipv6CidrBlocks : [];

  // 2. 子網有無 /64（無則從 VCN /56 取未用的並以 AddIpv6SubnetCidr 新增）
  emit?.({ stage: "subnet", message: "檢查子網的 IPv6 CIDR…" });
  let subnetCidr = String(
    subnet?.ipv6CidrBlock
    || (Array.isArray(subnet?.ipv6CidrBlocks) ? subnet.ipv6CidrBlocks[0] : "")
    || "",
  );
  if (!subnetCidr) {
    const existingSubnets = await api({
      method: "GET",
      path: "/20160918/subnets",
      query: { compartmentId: compartmentOcid, vcnId },
    });
    const used = (Array.isArray(existingSubnets) ? existingSubnets : [])
      .flatMap(item => [
        item?.ipv6CidrBlock,
        ...(Array.isArray(item?.ipv6CidrBlocks) ? item.ipv6CidrBlocks : []),
      ])
      .filter(Boolean);
    const candidate = pickSubnetIpv6Cidr(vcnCidrBlocks, used);
    if (!candidate) {
      throw new OciApiError("無法從 VCN 的 /56 配出未使用的子網 /64", 502);
    }
    emit?.({ stage: "subnet", message: `為子網指派 ${candidate}…` });
    await api({
      method: "POST",
      path: `/20160918/subnets/${encodeURIComponent(subnetId)}/actions/addIpv6Cidr`,
      body: { ipv6CidrBlock: candidate },
    });
    subnetCidr = candidate;
  }
  const ipv6SubnetCidr = subnetCidr;

  // 3. IGW 存在？私有子網無法公網 IPv6，僅警告略過路由
  emit?.({ stage: "igw", message: "檢查 Internet Gateway…" });
  const gateways = await api({
    method: "GET",
    path: "/20160918/internetGateways",
    query: { compartmentId: compartmentOcid, vcnId },
  });
  const igw = (Array.isArray(gateways) ? gateways : []).find(item => item?.id);
  if (!igw) {
    warnings.push("VCN 沒有 Internet Gateway，已跳過 ::/0 路由；私有子網的 IPv6 無法對外通訊。");
  } else {
    // 4. 路由表 ::/0 → IGW（OCI 是整表覆寫語意，必須先取既有 rules 合併）
    emit?.({ stage: "route", message: "檢查 ::/0 路由規則…" });
    const routeTableId = String(subnet?.routeTableId || "");
    if (routeTableId) {
      const routeTable = await api({ method: "GET", path: `/20160918/routeTables/${encodeURIComponent(routeTableId)}` });
      const rules = Array.isArray(routeTable?.routeRules) ? routeTable.routeRules : [];
      const hasV6Default = rules.some(rule => String(rule?.destination || "") === "::/0");
      if (!hasV6Default) {
        emit?.({ stage: "route", message: "新增 ::/0 → Internet Gateway 路由…" });
        await api({
          method: "PUT",
          path: `/20160918/routeTables/${encodeURIComponent(routeTableId)}`,
          body: {
            routeRules: [
              ...rules,
              { destination: "::/0", destinationType: "CIDR_BLOCK", networkEntityId: igw.id },
            ],
          },
        });
      }
    } else {
      warnings.push("子網未指定路由表，已跳過 ::/0 路由設定。");
    }
  }

  // 5. 安全清單入站 ::/0（與雲層防火牆同一呼叫合併處理）
  const { securityListId } = await resolveDefaultSecurityList(api, subnet);
  if (securityListId) {
    const { warnings: firewallWarnings } = await openSecurityList(ctx, { securityListId, emit });
    warnings.push(...firewallWarnings);
  } else {
    warnings.push("找不到子網的安全清單，已跳過雲層防火牆設定。");
  }

  // 6. VNIC 指派 IPv6（Oracle 選址；已有則跳過）
  emit?.({ stage: "assign", message: "為 VNIC 指派 IPv6 位址…" });
  const existingAssignments = await api({
    method: "GET",
    path: "/20160918/ipv6",
    query: { vnicId },
  });
  const existingV6 = Array.isArray(existingAssignments) ? existingAssignments : [];
  let ipv6Address = existingV6.map(readIpv6Address).find(Boolean) || "";
  if (!ipv6Address) {
    const assigned = await api({
      method: "POST",
      path: "/20160918/ipv6",
      body: { vnicId, ipv6SubnetCidr },
    });
    ipv6Address = readIpv6Address(assigned);
  } else {
    warnings.push("VNIC 已有 IPv6 位址，直接沿用。");
  }

  return { ipv6Address, warnings };
}

/** 輪詢 VCN 回到 AVAILABLE 且已分配 ipv6CidrBlocks（AddIpv6VcnCidr 為非同步操作）。 */
async function pollVcnAvailable(api, vcnId, attempts = 20) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const vcn = await api({ method: "GET", path: `/20160918/vcns/${encodeURIComponent(vcnId)}` });
    if (
      String(vcn?.lifecycleState || "") === "AVAILABLE"
      && Array.isArray(vcn?.ipv6CidrBlocks)
      && vcn.ipv6CidrBlocks.length > 0
    ) {
      return vcn;
    }
    await new Promise(resolve => setTimeout(resolve, 3_000));
  }
  throw new OciApiError("VCN IPv6 指派逾時（等待 AVAILABLE 超時）", 504);
}

// ─── 防火牆（Security List 全開） ───────────────────────────

/** 由子網取得預設安全清單 ID。 */
async function resolveDefaultSecurityList(api, subnet) {
  const securityListId = String(subnet?.defaultSecurityListId
    || (Array.isArray(subnet?.securityListIds) ? subnet.securityListIds[0] : "")
    || "");
  return { securityListId };
}

/**
 * 一鍵開防火牆（雲層）：Security List 全開
 * （TCP／UDP／ICMP，v4+v6 入站；全部協定出站）。冪等合併：已存在相同
 * 規則（同 protocol/source/destination/埠）則跳過；UpdateSecurityList 為
 * 整表覆寫語意，一律以「既有 + 新增」的合併結果送回。
 * @param {(progress: {stage: string, message: string}) => void} [emit] SSE 進度推送
 * @returns {Promise<{ added: string[], warnings: string[] }>}
 */
export async function openSecurityList(ctx, { securityListId, emit }) {
  const api = request(ctx);
  const warnings = [];

  emit?.({ stage: "security-list", message: "讀取安全清單既有規則…" });
  const securityList = await api({
    method: "GET",
    path: `/20160918/securityLists/${encodeURIComponent(securityListId)}`,
  });
  const ingress = Array.isArray(securityList?.ingressSecurityRules) ? securityList.ingressSecurityRules : [];
  const egress = Array.isArray(securityList?.egressSecurityRules) ? securityList.egressSecurityRules : [];

  const ingressRules = [
    { source: "0.0.0.0/0", protocol: "6" },   // TCP 全埠
    { source: "0.0.0.0/0", protocol: "17" },  // UDP 全埠
    { source: "0.0.0.0/0", protocol: "1" },   // ICMPv4
    { source: "::/0", protocol: "6" },
    { source: "::/0", protocol: "17" },
    { source: "::/0", protocol: "58" },       // ICMPv6
  ];
  const egressRules = [
    { destination: "0.0.0.0/0", protocol: "all" },
    { destination: "::/0", protocol: "all" },
  ];

  const existingIngressKeys = new Set(ingress.map(rule => ruleKey(rule)));
  const existingEgressKeys = new Set(egress.map(rule => ruleKey(rule)));
  const mergedIngress = [...ingress];
  const mergedEgress = [...egress];
  const added = [];

  for (const { source, protocol } of ingressRules) {
    const key = ruleKey({ protocol, source });
    if (existingIngressKeys.has(key)) {
      continue;
    }
    mergedIngress.push({
      protocol,
      source,
      sourceType: "CIDR_BLOCK",
      isStateless: false,
      description: "oci-console: allow all (one-click firewall)",
    });
    existingIngressKeys.add(key);
    added.push(`ingress ${protocol} ← ${source}`);
  }
  for (const { destination, protocol } of egressRules) {
    const key = ruleKey({ protocol, destination });
    if (existingEgressKeys.has(key)) {
      continue;
    }
    mergedEgress.push({
      protocol,
      destination,
      destinationType: "CIDR_BLOCK",
      isStateless: false,
      description: "oci-console: allow all (one-click firewall)",
    });
    existingEgressKeys.add(key);
    added.push(`egress ${protocol} → ${destination}`);
  }

  if (added.length === 0) {
    emit?.({ stage: "security-list", message: "安全清單已全開，無需變更。" });
    return { added, warnings };
  }

  emit?.({ stage: "security-list", message: `送出 ${added.length} 條新規則…` });
  await api({
    method: "PUT",
    path: `/20160918/securityLists/${encodeURIComponent(securityListId)}`,
    body: {
      ingressSecurityRules: mergedIngress,
      egressSecurityRules: mergedEgress,
    },
  });
  warnings.push(
    "雲層防火牆已全開；OCI 的 Ubuntu／Oracle Linux 映像出廠即在 iptables 擋掉 22 以外的埠，"
    + "其他埠仍不通時請於主機執行 iptables 清理（見完成畫面說明）。",
  );
  return { added, warnings };
}

/** 規則比對鍵：(protocol, source/destination, 埠範圍/ICMP 選項)。 */
function ruleKey(rule) {
  const direction = rule?.source !== undefined ? "in" : "out";
  const endpoint = String(rule?.source ?? rule?.destination ?? "");
  const portRange = rule?.tcpOptions?.destinationPortRange || rule?.udpOptions?.destinationPortRange;
  const ports = portRange ? `ports:${portRange.min ?? 0}-${portRange.max ?? 65535}` : "";
  const icmp = rule?.icmpOptions ? `icmp:${rule.icmpOptions.type ?? "*"}:${rule.icmpOptions.code ?? "*"}` : "";
  return `${String(rule?.protocol || "")}|${endpoint}|${direction}|${ports}|${icmp}`;
}

// ─── 保留公網 IP（Reserved Public IP，Phase 2）───────────────

/**
 * 列出 Compartment 內的保留公網 IP 清單。
 * @param {{ account: object, privateKeyPem: string }} ctx
 * @param {{ compartmentOcid?: string }} [options]
 */
export async function listReservedPublicIps(ctx, options = {}) {
  const api = request(ctx);
  const compartmentId = options.compartmentOcid || ctx.account.compartmentOcid;
  const items = await api({
    method: "GET",
    path: "/20160918/publicIps",
    query: {
      scope: "REGION",
      compartmentId,
      lifetime: "RESERVED",
    },
  });
  return Array.isArray(items) ? items : [];
}

/**
 * 建立（申請）新的保留公網 IP。
 * @param {{ account: object, privateKeyPem: string }} ctx
 * @param {{ compartmentOcid?: string, displayName?: string, privateIpId?: string }} [options]
 */
export async function createReservedPublicIp(ctx, options = {}) {
  const api = request(ctx);
  const compartmentId = options.compartmentOcid || ctx.account.compartmentOcid;
  const body = {
    compartmentId,
    lifetime: "RESERVED",
  };
  if (options.displayName) {
    body.displayName = options.displayName;
  }
  if (options.privateIpId) {
    body.privateIpId = options.privateIpId;
  }
  return api({
    method: "POST",
    path: "/20160918/publicIps",
    body,
  });
}

/**
 * 更新保留公網 IP（綁定 privateIpId 或解綁傳空字串）。
 * @param {{ account: object, privateKeyPem: string }} ctx
 * @param {string} publicIpId
 * @param {{ privateIpId?: string, displayName?: string }} [options]
 */
export async function updateReservedPublicIp(ctx, publicIpId, options = {}) {
  const api = request(ctx);
  const body = {};
  if (options.privateIpId !== undefined) {
    body.privateIpId = options.privateIpId || "";
  }
  if (options.displayName !== undefined) {
    body.displayName = options.displayName;
  }
  return api({
    method: "PUT",
    path: `/20160918/publicIps/${encodeURIComponent(publicIpId)}`,
    body,
  });
}

/**
 * 刪除（釋放）保留公網 IP。
 * @param {{ account: object, privateKeyPem: string }} ctx
 * @param {string} publicIpId
 */
export async function deleteReservedPublicIp(ctx, publicIpId) {
  const api = request(ctx);
  return api({
    method: "DELETE",
    path: `/20160918/publicIps/${encodeURIComponent(publicIpId)}`,
  });
}

// ─── 一鍵初始化網路（VCN + IGW + 路由 + 公開子網 + 安全清單） ──────────

/**
 * 在 compartment 內建立一組可立即開機的 IPv4 公開網路：
 * VCN（10.0.0.0/16）→ Internet Gateway → 路由表（0.0.0.0/0 指向 IGW）
 * → 安全清單（22/80/443 入站）→ 公開子網（10.0.0.0/24，啟動時配公網 IP）。
 * IPv6 路由（::/0）不在此預寫，待使用者實際開通 IPv6 時由 enableInstanceIpv6
 * 補齊，避免 OCI 拒絕在未啟用 IPv6 的 VCN 上建立 ::/0 路由。
 * 每一步先查詢是否已存在可用公開子網，重複執行不會產生重複資源（冪等）。
 * @param {{ account: object, privateKeyPem: string }} ctx
 * @param {{ compartmentOcid: string, name?: string, emit?: (progress: {stage: string, message: string}) => void }} options
 * @returns {Promise<{ vcnId: string, subnetId: string, securityListId: string, warnings: string[] }>}
 */
export async function initializeNetwork(ctx, options) {
  const { compartmentOcid, name = "console-vcn", emit = () => {} } = options || {};
  const api = request(ctx);
  const warnings = [];

  // 1. 檢查既有 AVAILABLE VCN 是否已有可用公開子網；有則直接沿用
  emit({ stage: "vcn", message: "檢查既有 VCN…" });
  const existingVcns = await api({ method: "GET", path: "/20160918/vcns", query: { compartmentId: compartmentOcid } });
  const availableVcns = (Array.isArray(existingVcns) ? existingVcns : [])
    .filter(vcn => vcn?.lifecycleState === "AVAILABLE" && vcn?.id)
    .slice(0, 10);
  if (availableVcns.length > 0) {
    for (const vcn of availableVcns) {
      const subnets = await api({
        method: "GET",
        path: "/20160918/subnets",
        query: { compartmentId: compartmentOcid, vcnId: vcn.id },
      });
      const publicSubnet = (Array.isArray(subnets) ? subnets : [])
        .find(subnet => subnet?.lifecycleState === "AVAILABLE" && !subnet?.prohibitPublicIpOnLaunch);
      if (publicSubnet) {
        emit({ stage: "vcn", message: `沿用既有 VCN：${vcn.displayName || vcn.id}` });
        const { securityListId } = await resolveDefaultSecurityList(api, publicSubnet);
        emit({ stage: "done", message: "已沿用既有公開網路" });
        return { vcnId: String(vcn.id), subnetId: String(publicSubnet.id), securityListId, warnings };
      }
    }
    warnings.push("既有 VCN 沒有可配公網 IP 的公開子網，已改為新建。");
  }

  // 2. 建立 VCN
  emit({ stage: "vcn", message: "建立 VCN（10.0.0.0/16）…" });
  const vcn = await api({
    method: "POST",
    path: "/20160918/vcns",
    body: {
      compartmentId: compartmentOcid,
      displayName: name,
      cidrBlocks: ["10.0.0.0/16"],
      dnsLabel: `console${Date.now().toString(36).slice(-6)}`,
    },
  });
  const vcnId = String(vcn?.id || "");
  if (!vcnId) throw new OciApiError("建立 VCN 失敗（未回傳 OCID）", 502);

  // 3. Internet Gateway
  emit({ stage: "igw", message: "建立 Internet Gateway…" });
  const igw = await api({
    method: "POST",
    path: "/20160918/internetGateways",
    body: { compartmentId: compartmentOcid, vcnId, displayName: `${name}-igw`, isEnabled: true },
  });
  const igwId = String(igw?.id || "");
  if (!igwId) throw new OciApiError("建立 Internet Gateway 失敗（未回傳 OCID）", 502);

  // 4. 路由表：IPv4 預設路由指向 IGW（IPv6 路由待開通 IPv6 時由 enableInstanceIpv6 補上）
  emit({ stage: "route", message: "建立路由表（0.0.0.0/0 → IGW）…" });
  const routeTable = await api({
    method: "POST",
    path: "/20160918/routeTables",
    body: {
      compartmentId: compartmentOcid,
      vcnId,
      displayName: `${name}-rt`,
      routeRules: [
        { destination: "0.0.0.0/0", destinationType: "CIDR_BLOCK", networkEntityId: igwId },
      ],
    },
  });
  const routeTableId = String(routeTable?.id || "");

  // 5. 安全清單：SSH／HTTP／HTTPS 入站，全部出站
  emit({ stage: "security-list", message: "建立安全清單（22/80/443）…" });
  const securityList = await api({
    method: "POST",
    path: "/20160918/securityLists",
    body: {
      compartmentId: compartmentOcid,
      vcnId,
      displayName: `${name}-sl`,
      ingressSecurityRules: [
        { protocol: "6", source: "0.0.0.0/0", sourceType: "CIDR_BLOCK", tcpOptions: { destinationPortRange: { min: 22, max: 22 } } },
        { protocol: "6", source: "0.0.0.0/0", sourceType: "CIDR_BLOCK", tcpOptions: { destinationPortRange: { min: 80, max: 80 } } },
        { protocol: "6", source: "0.0.0.0/0", sourceType: "CIDR_BLOCK", tcpOptions: { destinationPortRange: { min: 443, max: 443 } } },
      ],
      egressSecurityRules: [
        { protocol: "all", destination: "0.0.0.0/0", destinationType: "CIDR_BLOCK" },
      ],
    },
  });
  const securityListId = String(securityList?.id || "");

  // 6. 公開子網（啟動時自動配公網 IP）
  emit({ stage: "subnet", message: "建立公開子網（10.0.0.0/24）…" });
  const subnet = await api({
    method: "POST",
    path: "/20160918/subnets",
    body: {
      compartmentId: compartmentOcid,
      vcnId,
      displayName: `${name}-public`,
      cidrBlock: "10.0.0.0/24",
      prohibitPublicIpOnLaunch: false,
      ...(routeTableId ? { routeTableId } : {}),
      ...(securityListId ? { securityListIds: [securityListId] } : {}),
    },
  });
  const subnetId = String(subnet?.id || "");
  if (!subnetId) throw new OciApiError("建立子網失敗（未回傳 OCID）", 502);

  emit({ stage: "done", message: "網路初始化完成" });
  return { vcnId, subnetId, securityListId, warnings };
}

// ─── 安全清單規則管理（B：細粒度 CRUD）──────────────────────

/**
 * 把使用者輸入的規則轉為 OCI SecurityRule 形態。
 * @param {{ protocol?: string, cidr?: string, targetType?: string, sourceType?: string, destinationType?: string, portMin?: number, portMax?: number,
 *   icmpType?: number, icmpCode?: number, stateless?: boolean }} input
 * @param {"ingress" | "egress"} direction
 */
export function buildSecurityRule(input, direction) {
  const raw = String(input?.protocol ?? "").toLowerCase();
  const protocol = raw === "tcp" ? "6" : raw === "udp" ? "17" : raw === "icmp" ? "1"
    : raw === "icmpv6" ? "58" : raw === "all" ? "all" : raw;
  if (protocol !== "all" && (!/^\d+$/.test(protocol) || Number(protocol) > 255)) {
    throw new OciApiError("協議無效（可用 TCP/UDP/ICMP/ICMPv6/all 或 0-255 的協議編號）", 400);
  }

  const cidr = String(input?.cidr || "").trim();
  const targetType = String(input?.targetType ?? input?.sourceType ?? input?.destinationType ?? "CIDR_BLOCK").toUpperCase();
  if (targetType !== "CIDR_BLOCK" && targetType !== "SERVICE_CIDR_BLOCK") {
    throw new OciApiError("安全清單規則僅支援 CIDR_BLOCK 或 SERVICE_CIDR_BLOCK 目標", 400);
  }
  if (!cidr) throw new OciApiError("來源/目標 CIDR 或服務標籤不可空白", 400);
  if (targetType === "CIDR_BLOCK") {
    const parts = cidr.split("/");
    const addressType = isIP(parts[0]);
    const prefix = parts.length === 1 ? (addressType === 4 ? 32 : 128) : Number(parts[1]);
    if (parts.length > 2 || !addressType || !/^\d+$/.test(parts[1] ?? String(prefix))
      || !Number.isInteger(prefix) || prefix < 0 || prefix > (addressType === 4 ? 32 : 128)) {
      throw new OciApiError("來源/目標 CIDR 格式無效", 400);
    }
  }

  const rule = { protocol };
  if (input?.stateless) rule.isStateless = true;

  if (protocol === "6" || protocol === "17") {
    const min = Number(input?.portMin ?? input?.portMax ?? 0);
    const max = Number(input?.portMax ?? input?.portMin ?? 65535);
    if (!Number.isInteger(min) || !Number.isInteger(max) || min < 0 || max > 65535 || min > max) {
      throw new OciApiError("埠範圍無效（0-65535，起始不得大於結束）", 400);
    }
    const options = { destinationPortRange: { min, max } };
    if (protocol === "6") rule.tcpOptions = options;
    else rule.udpOptions = options;
  } else if (protocol === "1" || protocol === "58") {
    const type = Number(input?.icmpType ?? 3);
    const code = Number(input?.icmpCode ?? 4);
    if (!Number.isInteger(type) || !Number.isInteger(code) || type < 0 || type > 255 || code < 0 || code > 255) {
      throw new OciApiError("ICMP type/code 無效（0-255）", 400);
    }
    rule.icmpOptions = { type, code };
  }

  if (direction === "ingress") {
    rule.source = cidr;
    rule.sourceType = targetType;
  } else {
    rule.destination = cidr;
    rule.destinationType = targetType;
  }
  return rule;
}

/** 規則比對鍵：方向 + 協議 + 目標型別與值 + 埠範圍/ICMP + stateful/stateless，用於去重與定位。 */
export function securityRuleKey(rule) {
  const direction = rule?.source !== undefined ? "in" : "out";
  const endpoint = String(rule?.source ?? rule?.destination ?? "");
  const targetType = String(rule?.sourceType ?? rule?.destinationType ?? "CIDR_BLOCK");
  const portRange = rule?.tcpOptions?.destinationPortRange || rule?.udpOptions?.destinationPortRange;
  const ports = portRange ? `ports:${portRange.min ?? 0}-${portRange.max ?? 65535}` : "";
  const icmp = rule?.icmpOptions ? `icmp:${rule.icmpOptions.type ?? "*"}:${rule.icmpOptions.code ?? "*"}` : "";
  return `${String(rule?.protocol || "")}|${targetType}|${endpoint}|${direction}|${ports}|${icmp}|stateless:${rule?.isStateless === true}`;
}

// OCI 分頁：一次抓 1000 筆上限；Workers 子請求額度有限，追頁最多 20 頁。
const OCI_PAGE_LIMIT = 1000;
const OCI_MAX_PAGES = 20;

/**
 * 逐頁抓取 OCI 列表 API 並合併所有頁的項目。
 * OCI 以回應標頭 opc-next-page 提供下一頁游標；為避免 Workers 子請求耗盡，
 * 追頁上限 20 頁，超過即 console.warn 後停止（回傳已取得的部分）。
 * @param {{ account: object, privateKeyPem: string }} ctx
 * @param {string} path
 * @param {Record<string, string>} [query] 可含初始 page 游標
 * @returns {Promise<any[]>}
 */
export async function fetchAllOciPages(ctx, path, query = {}) {
  const { page: initialPage, ...baseQuery } = query;
  let page = typeof initialPage === "string" ? initialPage : "";
  const items = [];
  for (let fetched = 0; fetched < OCI_MAX_PAGES; fetched += 1) {
    const response = await ociSignedFetch({
      account: ctx.account,
      privateKeyPem: ctx.privateKeyPem,
      method: "GET",
      path,
      query: { ...baseQuery, limit: OCI_PAGE_LIMIT, ...(page ? { page } : {}) },
    });
    const body = await response.json();
    if (Array.isArray(body)) items.push(...body);
    const nextPage = response.headers.get("opc-next-page");
    if (!nextPage) return items;
    page = nextPage;
  }
  console.warn(`OCI 列表 ${path} 超過 ${OCI_MAX_PAGES} 頁上限，已停止追頁（已取得 ${items.length} 筆）`);
  return items;
}

/** 列出 compartment 內的安全清單（自動合併所有分頁）。 */
export async function listSecurityLists(ctx, options = {}) {
  const compartmentId = options.compartmentOcid || ctx.account.compartmentOcid;
  const query = { compartmentId };
  if (options.vcnId) query.vcnId = options.vcnId;
  if (options.page) query.page = options.page;
  const items = await fetchAllOciPages(ctx, "/20160918/securityLists", query);
  return { items, nextPage: null };
}

/**
 * 建立安全清單（綁定到指定 VCN，初始無規則）。
 * @param {{ account: object, privateKeyPem: string }} ctx
 * @param {{ compartmentOcid?: string, vcnId: string, name: string }} options
 */
export async function createSecurityList(ctx, { compartmentOcid, vcnId, name }) {
  return request(ctx)({
    method: "POST",
    path: "/20160918/securityLists",
    body: {
      compartmentId: compartmentOcid || ctx.account.compartmentOcid,
      vcnId,
      displayName: name,
      ingressSecurityRules: [],
      egressSecurityRules: [],
    },
  });
}

/** 刪除安全清單（VCN 的 Default Security List 由 OCI 拒絕刪除）。 */
export async function deleteSecurityList(ctx, securityListId) {
  return ociSignedFetch({
    account: ctx.account,
    privateKeyPem: ctx.privateKeyPem,
    method: "DELETE",
    path: `/20160918/securityLists/${encodeURIComponent(securityListId)}`,
  });
}
/** 更新安全清單名稱並保留 VCN、compartment 與所有規則。 */
export async function renameSecurityList(ctx, securityListId, name) {
  const current = await getSecurityList(ctx, securityListId);
  if (!current) throw new OciApiError("安全清單不存在", 404);
  return request(ctx)({
    method: "PUT",
    path: `/20160918/securityLists/${encodeURIComponent(securityListId)}`,
    body: {
      displayName: name,
      compartmentId: current.compartmentId,
      vcnId: current.vcnId,
      ingressSecurityRules: Array.isArray(current.ingressSecurityRules) ? current.ingressSecurityRules : [],
      egressSecurityRules: Array.isArray(current.egressSecurityRules) ? current.egressSecurityRules : [],
    },
  });
}

/**
 * 依規則鍵替換單條規則，保留清單其餘規則與另一方向。
 * 以 securityRuleKey 定位而非陣列索引：背景刷新後索引會漂移，鍵值則穩定。
 * 找不到鍵（規則已被改動）時回 409，要求前端重新載入。
 */
export async function editSecurityRuleByKey(ctx, securityListId, direction, ruleKey, input) {
  if (direction !== "ingress" && direction !== "egress") throw new OciApiError("規則方向無效", 400);
  const api = request(ctx);
  const current = await api({ method: "GET", path: `/20160918/securityLists/${encodeURIComponent(securityListId)}` });
  if (!current) throw new OciApiError("安全清單不存在", 404);
  const ingress = Array.isArray(current.ingressSecurityRules) ? [...current.ingressSecurityRules] : [];
  const egress = Array.isArray(current.egressSecurityRules) ? [...current.egressSecurityRules] : [];
  const target = direction === "egress" ? egress : ingress;
  const index = target.findIndex(existing => securityRuleKey(existing) === ruleKey);
  if (index < 0) throw new OciApiError("規則已變更，請重新載入", 409);
  target[index] = buildSecurityRule(input, direction);
  await api({
    method: "PUT",
    path: `/20160918/securityLists/${encodeURIComponent(securityListId)}`,
    body: { ingressSecurityRules: ingress, egressSecurityRules: egress },
  });
}

/** 取得單一安全清單（含規則）。 */
export async function getSecurityList(ctx, securityListId) {
  return request(ctx)({
    method: "GET",
    path: `/20160918/securityLists/${encodeURIComponent(securityListId)}`,
  });
}

/**
 * 全量替換安全清單規則（未提供的方向沿用現值）。
 * @param {{ account: object, privateKeyPem: string }} ctx
 * @param {string} securityListId
 * @param {{ ingress?: Array<any>, egress?: Array<any> }} rules
 */
export async function updateSecurityListRules(ctx, securityListId, rules) {
  const api = request(ctx);
  const current = await api({
    method: "GET",
    path: `/20160918/securityLists/${encodeURIComponent(securityListId)}`,
  });
  const body = {
    ingressSecurityRules: Array.isArray(rules?.ingress)
      ? rules.ingress
      : (Array.isArray(current?.ingressSecurityRules) ? current.ingressSecurityRules : []),
    egressSecurityRules: Array.isArray(rules?.egress)
      ? rules.egress
      : (Array.isArray(current?.egressSecurityRules) ? current.egressSecurityRules : []),
  };
  return api({
    method: "PUT",
    path: `/20160918/securityLists/${encodeURIComponent(securityListId)}`,
    body,
  });
}

/**
 * 新增單條規則（重複規則直接視為已存在，回 added:false）。
 */
export async function addSecurityRule(ctx, securityListId, input) {
  const api = request(ctx);
  const current = await api({
    method: "GET",
    path: `/20160918/securityLists/${encodeURIComponent(securityListId)}`,
  });
  if (!current) {
    throw new OciApiError("安全清單不存在", 404);
  }
  const direction = input?.direction === "egress" ? "egress" : "ingress";
  const rule = buildSecurityRule(input, direction);
  const list = direction === "ingress"
    ? (Array.isArray(current.ingressSecurityRules) ? current.ingressSecurityRules : [])
    : (Array.isArray(current.egressSecurityRules) ? current.egressSecurityRules : []);
  if (list.some(existing => securityRuleKey(existing) === securityRuleKey(rule))) {
    return { added: false };
  }
  const next = [...list, rule];
  await api({
    method: "PUT",
    path: `/20160918/securityLists/${encodeURIComponent(securityListId)}`,
    body: direction === "ingress"
      ? {
        egressSecurityRules: Array.isArray(current.egressSecurityRules) ? current.egressSecurityRules : [],
        ingressSecurityRules: next,
      }
      : {
        egressSecurityRules: next,
        ingressSecurityRules: Array.isArray(current.ingressSecurityRules) ? current.ingressSecurityRules : [],
      },
  });
  return { added: true };
}

/**
 * 依規則鍵刪除單條規則（以 securityRuleKey 定位，避免背景刷新後刪錯）。
 * 找不到鍵時回 409，要求前端重新載入。
 */
export async function removeSecurityRuleByKey(ctx, securityListId, direction, ruleKey) {
  if (direction !== "ingress" && direction !== "egress") throw new OciApiError("規則方向無效", 400);
  const api = request(ctx);
  const current = await api({
    method: "GET",
    path: `/20160918/securityLists/${encodeURIComponent(securityListId)}`,
  });
  if (!current) {
    throw new OciApiError("安全清單不存在", 404);
  }
  const ingress = Array.isArray(current.ingressSecurityRules) ? [...current.ingressSecurityRules] : [];
  const egress = Array.isArray(current.egressSecurityRules) ? [...current.egressSecurityRules] : [];
  const target = direction === "egress" ? egress : ingress;
  const index = target.findIndex(existing => securityRuleKey(existing) === ruleKey);
  if (index < 0) {
    throw new OciApiError("規則已變更，請重新載入", 409);
  }
  target.splice(index, 1);
  await api({
    method: "PUT",
    path: `/20160918/securityLists/${encodeURIComponent(securityListId)}`,
    body: { ingressSecurityRules: ingress, egressSecurityRules: egress },
  });
}

/**
 * 規則視圖（給前端顯示）：把 OCI 規則轉成扁平欄位。
 * @param {any} rule
 * @param {"ingress" | "egress"} direction
 */
export function toSecurityRuleView(rule, direction) {
  const portRange = rule?.tcpOptions?.destinationPortRange || rule?.udpOptions?.destinationPortRange;
  return {
    ruleKey: securityRuleKey(rule),
    protocol: String(rule?.protocol ?? ""),
    source: rule?.source ? String(rule.source) : "",
    destination: rule?.destination ? String(rule.destination) : "",
    targetType: String(rule?.sourceType ?? rule?.destinationType ?? "CIDR_BLOCK"),
    portMin: portRange?.min ?? null,
    portMax: portRange?.max ?? null,
    icmpType: rule?.icmpOptions?.type ?? null,
    icmpCode: rule?.icmpOptions?.code ?? null,
    description: "",
    stateless: rule?.isStateless === true,
    direction,
  };
}

// ─── VCN／子網管理（B：刪除）───────────────────────────────

/** 列出 compartment 內的 VCN（自動合併所有分頁）。 */
export async function listVcns(ctx, options = {}) {
  const compartmentId = options.compartmentOcid || ctx.account.compartmentOcid;
  const query = { compartmentId };
  if (options.page) query.page = options.page;
  const items = await fetchAllOciPages(ctx, "/20160918/vcns", query);
  return { items, nextPage: null };
}

/** 列出子網（可依 VCN 過濾，自動合併所有分頁）。 */
export async function listSubnets(ctx, options = {}) {
  const compartmentId = options.compartmentOcid || ctx.account.compartmentOcid;
  const query = { compartmentId };
  if (options.vcnId) query.vcnId = options.vcnId;
  if (options.page) query.page = options.page;
  const items = await fetchAllOciPages(ctx, "/20160918/subnets", query);
  return { items, nextPage: null };
}

/** 刪除 VCN（仍有子網時 OCI 會拒絕，錯誤原文上拋）。 */
export async function deleteVcn(ctx, vcnId) {
  return ociSignedFetch({
    account: ctx.account,
    privateKeyPem: ctx.privateKeyPem,
    method: "DELETE",
    path: `/20160918/vcns/${encodeURIComponent(vcnId)}`,
  });
}

/**
 * 更新子網的安全清單（OCI 要求至少一份、且必須與子網同 VCN）。
 * 陣列第一筆為主要安全清單。
 * @param {{ account: object, privateKeyPem: string }} ctx
 * @param {string} subnetId
 * @param {string[]} securityListIds
 */
export async function updateSubnetSecurityLists(ctx, subnetId, securityListIds) {
  if (!Array.isArray(securityListIds) || securityListIds.length === 0) {
    throw new OciApiError("至少需要一份安全清單", 400);
  }
  return request(ctx)({
    method: "PUT",
    path: `/20160918/subnets/${encodeURIComponent(subnetId)}`,
    body: { securityListIds },
  });
}

/** 刪除子網（仍有 VNIC 時 OCI 會拒絕）。 */
export async function deleteSubnet(ctx, subnetId) {
  return ociSignedFetch({
    account: ctx.account,
    privateKeyPem: ctx.privateKeyPem,
    method: "DELETE",
    path: `/20160918/subnets/${encodeURIComponent(subnetId)}`,
  });
}

// ─── IPv6 關閉 ─────────────────────────────────────────────

/** 列出 VNIC 的 IPv6 資源。 */
export async function listIpv6s(ctx, { vnicId }) {
  const items = await request(ctx)({
    method: "GET",
    path: "/20160918/ipv6",
    query: { vnicId, scope: "REGION" },
  });
  return Array.isArray(items) ? items : [];
}

/** 刪除單一 IPv6 資源。 */
export async function deleteIpv6(ctx, ipv6Id) {
  return ociSignedFetch({
    account: ctx.account,
    privateKeyPem: ctx.privateKeyPem,
    method: "DELETE",
    path: `/20160918/ipv6/${encodeURIComponent(ipv6Id)}`,
  });
}

/**
 * 關閉執行個體主要 VNIC 的全部 IPv6 位址。
 * 先列再刪，最後輪詢確認清空（OCI 刪除為非同步）。
 * @param {{ account: object, privateKeyPem: string }} ctx
 * @param {{ vnicId: string, emit?: (progress: { stage: string, message: string }) => void }} options
 * @returns {Promise<{ removed: number, addresses: string[] }>}
 */
export async function disableInstanceIpv6(ctx, { vnicId, emit }) {
  const api = request(ctx);
  emit?.({ stage: "list", message: "查詢現有 IPv6 位址…" });
  const before = await listIpv6s(ctx, { vnicId });
  const addresses = before.map(item => String(item?.ipAddress || "")).filter(Boolean);
  if (before.length === 0) {
    return { removed: 0, addresses: [] };
  }
  emit?.({ stage: "delete", message: `刪除 ${before.length} 個 IPv6 位址…` });
  for (const item of before) {
    if (item?.id) {
      await api({ method: "DELETE", path: `/20160918/ipv6/${encodeURIComponent(item.id)}` });
    }
  }
  emit?.({ stage: "done", message: "等待 OCI 完成刪除…" });
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const left = await listIpv6s(ctx, { vnicId });
    if (left.length === 0) break;
    await new Promise(resolve => setTimeout(resolve, 1200));
  }
  return { removed: before.length, addresses };
}
