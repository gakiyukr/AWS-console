// OCI Compute（執行個體）呼叫：列表、單台查詢與電源操作。
// 所有請求經 oci-request.js 簽章；account 為 oci-account.js 的 ociAccount
// 形態（tenancyOcid/userOcid/fingerprint/region），privateKeyPem 為解密後明文。
import { ociRequestJson, ociSignedFetch } from "./oci-request.js";

/**
 * 列出 compartment 內的執行個體。
 * @param {{ account: object, privateKeyPem: string }} ctx
 * @param {{ page?: string | null, compartmentOcid?: string }} [options]
 *   page 為 OCI 回應標頭 opc-next-page 的續頁權杖；compartmentOcid 預設帳號設定。
 * @returns {Promise<{ items: Array<any>, nextPage: string | null }>}
 */
export async function listInstances(ctx, options = {}) {
  const compartmentOcid = options.compartmentOcid || ctx.account.compartmentOcid;
  const query = { compartmentId: compartmentOcid };
  if (options.page) {
    query.page = options.page;
  }
  const response = await ociSignedFetch({
    account: ctx.account,
    privateKeyPem: ctx.privateKeyPem,
    method: "GET",
    path: "/20160918/instances",
    query,
  });
  const items = await response.json();
  return {
    items: Array.isArray(items) ? items : [],
    // opc-next-page：還有下一頁時的續頁權杖（oded pagination）
    nextPage: response.headers.get("opc-next-page"),
  };
}

/** 單一區域的逐頁收集上限：避免 OCI 異常回傳無限續頁權杖時無限迴圈。 */
export const MAX_INSTANCE_PAGES = 10;

/**
 * 依續頁權杖逐頁收集執行個體（可注入 fetchPage 以便測試與重用）。
 * fetchPage(page) 需回傳 { items, nextPage }；nextPage 為空即結束。
 * 達到 maxPages 頁仍有續頁權杖時，回傳 truncated: true 供呼叫端決定是否捨棄本次結果。
 * @param {(page: string | null) => Promise<{ items?: Array<any>, nextPage?: string | null }>} fetchPage
 * @param {{ maxPages?: number }} [options]
 * @returns {Promise<{ items: Array<any>, pages: number, truncated: boolean }>}
 */
export async function collectInstancesPages(fetchPage, options = {}) {
  const maxPages = Number.isInteger(options.maxPages) && options.maxPages > 0
    ? options.maxPages
    : MAX_INSTANCE_PAGES;
  const items = [];
  let page = null;
  let pages = 0;
  let truncated = false;
  for (;;) {
    const result = await fetchPage(page);
    pages += 1;
    if (Array.isArray(result?.items)) items.push(...result.items);
    const nextPage = result?.nextPage || null;
    if (!nextPage) break;
    if (pages >= maxPages) {
      truncated = true;
      break;
    }
    page = nextPage;
  }
  return { items, pages, truncated };
}

/**
 * 列出區域內全部執行個體（跟隨 opc-next-page）；listInstances 維持單頁 primitive。
 * @param {{ account: object, privateKeyPem: string }} ctx
 * @param {{ compartmentOcid?: string, maxPages?: number }} [options]
 * @returns {Promise<{ items: Array<any>, pages: number, truncated: boolean }>}
 */
export async function listAllInstances(ctx, options = {}) {
  const { maxPages, ...rest } = options;
  return collectInstancesPages(
    page => listInstances(ctx, { ...rest, page }),
    { maxPages },
  );
}

/** 取得單一執行個體；不存在時 OCI 回 404 → OciApiError。 */
export async function getInstance(ctx, instanceId) {
  return ociRequestJson({
    account: ctx.account,
    privateKeyPem: ctx.privateKeyPem,
    method: "GET",
    path: `/20160918/instances/${encodeURIComponent(instanceId)}`,
  });
}

/**
 * 電源／生命週期動作。action 為 OCI InstanceAction 名稱：
 * START、STOP（強制）、SOFTSTOP（優雅）、SOFTRESET（優雅重啟）、RESET（強制重啟）。
 * 回應為過渡態的執行個體物件（lifecycleState: STARTING/STOPPING…）。
 */
export async function instanceAction(ctx, instanceId, action) {
  return ociRequestJson({
    account: ctx.account,
    privateKeyPem: ctx.privateKeyPem,
    method: "POST",
    path: `/20160918/instances/${encodeURIComponent(instanceId)}`,
    query: { action },
  });
}

/**
 * 更新執行個體（改名/規格/標籤）。
 * details 只帶要變更的欄位：displayName、shape、shapeConfig、freeformTags。
 * @param {{ account: object, privateKeyPem: string }} ctx
 * @param {string} instanceId
 * @param {{ displayName?: string, shape?: string, shapeConfig?: { ocpus?: number, memoryInGBs?: number },
 *   freeformTags?: Record<string, string> }} details
 */
export async function updateInstance(ctx, instanceId, details) {
  return ociRequestJson({
    account: ctx.account,
    privateKeyPem: ctx.privateKeyPem,
    method: "PUT",
    path: `/20160918/instances/${encodeURIComponent(instanceId)}`,
    body: details,
  });
}

/**
 * 列出 compartment 內的引導卷（分頁）。
 * @param {{ account: object, privateKeyPem: string }} ctx
 * @param {{ compartmentOcid?: string, page?: string | null }} [options]
 * @returns {Promise<{ items: Array<any>, nextPage: string | null }>}
 */
export async function listBootVolumes(ctx, options = {}) {
  const compartmentId = options.compartmentOcid || ctx.account.compartmentOcid;
  const query = { compartmentId };
  if (options.page) query.page = options.page;
  const response = await ociSignedFetch({
    account: ctx.account,
    privateKeyPem: ctx.privateKeyPem,
    method: "GET",
    path: "/20160918/bootVolumes",
    query,
  });
  const items = await response.json();
  return { items: Array.isArray(items) ? items : [], nextPage: response.headers.get("opc-next-page") };
}

/** 取得單一引導卷。 */
export async function getBootVolume(ctx, bootVolumeId) {
  return ociRequestJson({
    account: ctx.account,
    privateKeyPem: ctx.privateKeyPem,
    method: "GET",
    path: `/20160918/bootVolumes/${encodeURIComponent(bootVolumeId)}`,
  });
}

/**
 * 更新引導卷：擴容（sizeInGBs）與效能（vpusPerGB，10/20/30/40/50/60/70/80/90/100）。
 * 只能擴不能縮；OCI 端會驗證。兩者皆可選，至少提供一個。
 * @param {{ account: object, privateKeyPem: string }} ctx
 * @param {string} bootVolumeId
 * @param {{ sizeInGBs?: number, vpusPerGB?: number }} details
 */
export async function updateBootVolume(ctx, bootVolumeId, { sizeInGBs, vpusPerGB }) {
  const body = {};
  if (sizeInGBs !== undefined) body.sizeInGBs = sizeInGBs;
  if (vpusPerGB !== undefined) body.vpusPerGB = vpusPerGB;
  return ociRequestJson({
    account: ctx.account,
    privateKeyPem: ctx.privateKeyPem,
    method: "PUT",
    path: `/20160918/bootVolumes/${encodeURIComponent(bootVolumeId)}`,
    body,
  });
}

/** 刪除引導卷（未掛載才能刪；OCI 端驗證）。 */
export async function deleteBootVolume(ctx, bootVolumeId) {
  return ociSignedFetch({
    account: ctx.account,
    privateKeyPem: ctx.privateKeyPem,
    method: "DELETE",
    path: `/20160918/bootVolumes/${encodeURIComponent(bootVolumeId)}`,
  });
}

/**
 * 列出引導卷掛載（可依執行個體過濾）；用於標示引導卷屬於哪台機器。
 * @param {{ account: object, privateKeyPem: string }} ctx
 * @param {{ compartmentOcid?: string, instanceId?: string }} [options]
 */
export async function listBootVolumeAttachments(ctx, options = {}) {
  const compartmentId = options.compartmentOcid || ctx.account.compartmentOcid;
  const query = { compartmentId };
  if (options.instanceId) query.instanceId = options.instanceId;
  const items = await ociRequestJson({
    account: ctx.account,
    privateKeyPem: ctx.privateKeyPem,
    method: "GET",
    path: "/20160918/bootVolumeAttachments",
    query,
  });
  return Array.isArray(items) ? items : [];
}

/**
 * 終止（刪除）執行個體：DELETE /20160918/instances/{instanceId}。
 * @param {{ account: object, privateKeyPem: string }} ctx
 * @param {string} instanceId
 * @param {{ preserveBootVolume?: boolean }} [options]
 */
export async function terminateInstance(ctx, instanceId, options = {}) {
  const query = {};
  if (options.preserveBootVolume) {
    query.preserveBootVolume = "true";
  }
  return ociSignedFetch({
    account: ctx.account,
    privateKeyPem: ctx.privateKeyPem,
    method: "DELETE",
    path: `/20160918/instances/${encodeURIComponent(instanceId)}`,
    query,
  });
}

