// OCI 觀測：流量（Monitoring）、成本（Usage）、配額（Limits）與套餐識別（OSP Gateway）。
// - Monitoring：service "telemetry"，POST /20180401/metrics/actions/summarizeMetricsData；
//   網路流量使用 oci_vcn namespace（VnicToNetworkBytes 入站、VnicFromNetworkBytes 出站）。
// - Usage：service "usageapi"，POST /20200107/usages（RequestSummarizedUsages）。
// - Limits：service "limits"，/20190729 系列；使用量需以 tenancy 根 compartment 查
//   （子 compartment 會回 0）。
// - 套餐：service "ospgateway"，需 home region 端點與訂閱讀取權限；無權限時 fail-soft。
import { ociRequestJson } from "./oci-request.js";
import { OciApiError } from "./oci-error.js";

const TRAFFIC_NAMESPACE = "oci_vcn";
const IN_METRIC = "VnicToNetworkBytes";
const OUT_METRIC = "VnicFromNetworkBytes";

function withRegion(ctx, region) {
  const target = String(region || "").trim();
  if (!target || target === ctx.account.region) return ctx;
  return { ...ctx, account: { ...ctx.account, region: target } };
}

function request(ctx, service) {
  return (options) => ociRequestJson({
    ...options,
    service,
    account: ctx.account,
    privateKeyPem: ctx.privateKeyPem,
  });
}

async function listAll(fetchPage) {
  const items = [];
  let page = null;
  for (let i = 0; i < 20; i += 1) {
    const response = await fetchPage(page);
    const data = await response.json();
    if (Array.isArray(data)) items.push(...data);
    page = response.headers.get("opc-next-page");
    if (!page) break;
  }
  return items;
}

// ─── 流量（Monitoring）─────────────────────────────────────

/**
 * 執行一次 Monitoring MQL 查詢，回傳排序後的時間序列。
 * @param {{ account: object, privateKeyPem: string }} ctx
 * @param {{ namespace: string, query: string, startTime: string, endTime: string, region?: string }} options
 */
export async function summarizeMetrics(ctx, { namespace, query, startTime, endTime, region }) {
  const api = request(withRegion(ctx, region), "telemetry");
  const payload = await api({
    method: "POST",
    path: "/20180401/metrics/actions/summarizeMetricsData",
    query: { compartmentId: ctx.account.compartmentOcid },
    body: {
      namespace,
      query,
      startTime,
      endTime,
    },
  });
  const points = [];
  for (const metric of Array.isArray(payload) ? payload : []) {
    for (const point of Array.isArray(metric?.aggregatedDatapoints) ? metric.aggregatedDatapoints : []) {
      if (!point?.timestamp || typeof point.value !== "number") continue;
      const time = new Date(point.timestamp);
      if (Number.isNaN(time.getTime())) continue;
      points.push({ time: time.toISOString(), value: point.value });
    }
  }
  return points.sort((a, b) => a.time.localeCompare(b.time));
}

/**
 * 單一 VNIC 的入站/出站流量時間序列。
 * @param {{ account: object, privateKeyPem: string }} ctx
 * @param {{ vnicId: string, start: string, end: string, interval?: string, region?: string }} options
 */
export async function getTrafficData(ctx, { vnicId, start, end, interval = "5m", region }) {
  if (!vnicId) {
    throw new OciApiError("請選擇 VNIC", 400);
  }
  const startTime = new Date(start);
  const endTime = new Date(end);
  if (Number.isNaN(startTime.getTime()) || Number.isNaN(endTime.getTime())) {
    throw new OciApiError("時間格式不正確", 400);
  }
  if (endTime <= startTime) {
    throw new OciApiError("結束時間必須晚於開始時間", 400);
  }
  const span = String(interval).replace(/[^0-9a-z]/gi, "");
  if (!/^[0-9]+(m|h|d)$/.test(span)) {
    throw new OciApiError("間隔格式無效（如 1m、5m、60m）", 400);
  }

  const buildQuery = metric => `${metric}[${span}]{resourceId = "${vnicId}"}.sum()`;
  const [inbound, outbound] = await Promise.all([
    summarizeMetrics(ctx, {
      namespace: TRAFFIC_NAMESPACE,
      query: buildQuery(IN_METRIC),
      startTime: startTime.toISOString(),
      endTime: endTime.toISOString(),
      region,
    }),
    summarizeMetrics(ctx, {
      namespace: TRAFFIC_NAMESPACE,
      query: buildQuery(OUT_METRIC),
      startTime: startTime.toISOString(),
      endTime: endTime.toISOString(),
      region,
    }),
  ]);

  const outMap = new Map(outbound.map(point => [point.time, point.value]));
  const times = inbound.map(point => point.time).filter(time => outMap.has(time));
  return {
    time: times,
    inbound: times.map(time => inbound.find(point => point.time === time)?.value ?? 0),
    outbound: times.map(time => outMap.get(time) ?? 0),
  };
}

/** 單一 VNIC 的月度（UTC）入站/出站合計 bytes。 */
export async function getMonthlyTraffic(ctx, { vnicId, year, month, region }) {
  if (!vnicId) {
    throw new OciApiError("請選擇 VNIC", 400);
  }
  const y = Number(year);
  const m = Number(month);
  if (!Number.isInteger(y) || !Number.isInteger(m) || m < 1 || m > 12) {
    throw new OciApiError("年月參數無效", 400);
  }
  const start = new Date(Date.UTC(y, m - 1, 1)).toISOString();
  const end = new Date(Date.UTC(y, m, 1)).toISOString();
  const buildQuery = metric => `${metric}[1440m]{resourceId = "${vnicId}"}.sum()`;
  const [inbound, outbound] = await Promise.all([
    summarizeMetrics(ctx, { namespace: TRAFFIC_NAMESPACE, query: buildQuery(IN_METRIC), startTime: start, endTime: end, region }),
    summarizeMetrics(ctx, { namespace: TRAFFIC_NAMESPACE, query: buildQuery(OUT_METRIC), startTime: start, endTime: end, region }),
  ]);
  const total = points => points.reduce((sum, point) => sum + (Number(point.value) || 0), 0);
  return { inbound: total(inbound), outbound: total(outbound) };
}

// ─── 成本（Usage API）──────────────────────────────────────

const REPORT_GROUP_BY = {
  MONTHLY_COST: ["service"],
  COST_BY_SERVICE: ["service"],
  COST_BY_COMPARTMENT: ["compartmentName"],
  COST_BY_SERVICE_AND_SKU: ["service", "skuName"],
  COST_BY_SERVICE_AND_DESCRIPTION: ["service", "skuPartNumber"],
};

/**
 * 成本／用量分析（RequestSummarizedUsages，分頁聚合）。
 * @param {{ account: object, privateKeyPem: string }} ctx
 * @param {{ startDate: string, endDate: string, granularity?: string, queryType?: string,
 *   reportType?: string, region?: string }} options
 * @returns {Promise<{ items: Array<object>, totalCost: number, currency: string, total: number }>}
 */
export async function getCostAnalysis(ctx, {
  startDate,
  endDate,
  granularity = "DAILY",
  queryType = "COST",
  reportType = "COST_BY_SERVICE",
  region,
}) {
  const start = new Date(`${startDate}T00:00:00Z`);
  const end = new Date(`${endDate}T00:00:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    throw new OciApiError("日期格式不正確（YYYY-MM-DD）", 400);
  }
  // OCI 的結束時間不含當日，補一天涵蓋 endDate 全天
  end.setUTCDate(end.getUTCDate() + 1);
  if (end <= start) {
    throw new OciApiError("日期範圍不正確", 400);
  }
  const groupBy = REPORT_GROUP_BY[reportType] || REPORT_GROUP_BY.COST_BY_SERVICE;
  const details = {
    tenantId: ctx.account.tenancyOcid,
    timeUsageStarted: start.toISOString(),
    timeUsageEnded: end.toISOString(),
    granularity: String(granularity).toUpperCase() === "MONTHLY" ? "MONTHLY" : "DAILY",
    queryType: String(queryType).toUpperCase() === "USAGE" ? "USAGE" : "COST",
    groupBy,
    isAggregateByTime: groupBy.some(key => key.startsWith("compartment")) ? false : false,
    ...(groupBy.some(key => key.startsWith("compartment")) ? { compartmentDepth: 1 } : {}),
  };

  const api = request(withRegion(ctx, region), "usageapi");
  const items = [];
  let currency = "";
  let page = null;
  for (let i = 0; i < 20; i += 1) {
    const response = await api({
      method: "POST",
      path: "/20200107/usages",
      body: details,
      ...(page ? { query: { page } } : {}),
    });
    const rows = Array.isArray(response?.usageAggregation?.items) ? response.usageAggregation.items : [];
    for (const row of rows) {
      const rawCurrency = String(row?.currency || "").trim();
      if (rawCurrency) currency = rawCurrency;
      const started = row?.timeUsageStarted ? new Date(row.timeUsageStarted) : null;
      const time = started && !Number.isNaN(started.getTime()) ? started : null;
      const date = time
        ? (details.granularity === "MONTHLY"
          ? `${time.getUTCFullYear()}-${String(time.getUTCMonth() + 1).padStart(2, "0")}`
          : time.toISOString().slice(0, 10))
        : "";
      items.push({
        service: String(row?.service || ""),
        description: String(row?.skuPartNumber || ""),
        skuName: String(row?.skuName || ""),
        compartmentName: String(row?.compartmentName || ""),
        region: String(row?.region || ""),
        date,
        cost: Number(row?.computedAmount || 0),
        quantity: Number(row?.computedQuantity || 0),
        currency: rawCurrency,
        unit: String(row?.unit || ""),
      });
    }
    page = response.headers?.get?.("opc-next-page") || null;
    if (!page) break;
  }

  return {
    items,
    total: items.length,
    currency: currency || "USD",
    totalCost: items.reduce((sum, row) => sum + row.cost, 0),
  };
}

// ─── 套餐識別（OSP Gateway）────────────────────────────────

/**
 * 偵測 tenancy 套餐（FREE_TIER / PAYG 等）；無權限或無訂閱時回 null。
 * 必須用 home region 端點查詢。
 */
export async function getPlanType(ctx) {
  try {
    const subscriptions = await ociRequestJson({
      account: ctx.account,
      privateKeyPem: ctx.privateKeyPem,
      service: "identity",
      method: "GET",
      path: `/20160918/tenancies/${encodeURIComponent(ctx.account.tenancyOcid)}/regionSubscriptions`,
    });
    const home = (Array.isArray(subscriptions) ? subscriptions : [])
      .find(row => row?.isHomeRegion === true && row?.regionName)?.regionName;
    if (!home) return null;
    const api = request(withRegion(ctx, home), "ospgateway");
    const payload = await api({
      method: "GET",
      path: "/20210101/subscriptions",
      query: {
        compartmentId: ctx.account.tenancyOcid,
        ospHomeRegion: home,
        limit: "10",
      },
    });
    const item = (Array.isArray(payload?.subscriptionCollection?.items)
      ? payload.subscriptionCollection.items
      : [])[0];
    if (!item) return null;
    return {
      planType: String(item.planType || ""),
      accountType: String(item.accountType || ""),
    };
  } catch {
    return null;
  }
}

// ─── 配額（Limits）──────────────────────────────────────────

/** 列出 Limits 服務名清單。 */
export async function listLimitServices(ctx, region) {
  const api = request(withRegion(ctx, region), "limits");
  const rows = await listAll(page => api({
    method: "GET",
    path: "/20190729/services",
    query: { compartmentId: ctx.account.compartmentOcid, limit: "100", ...(page ? { page } : {}) },
  }));
  return [...new Set(rows.map(row => String(row?.name || "")).filter(Boolean))].sort();
}

/** 取得單一 limit 的使用量與剩餘量（必須以 tenancy 根 compartment 查）。 */
export async function getResourceAvailability(ctx, { serviceName, limitName, availabilityDomain, region }) {
  const api = request(withRegion(ctx, region), "limits");
  const query = {
    compartmentId: ctx.account.tenancyOcid,
    serviceName,
    limitName,
  };
  if (availabilityDomain) query.availabilityDomain = availabilityDomain;
  const payload = await api({
    method: "GET",
    path: `/20190729/services/${encodeURIComponent(serviceName)}/limits/${encodeURIComponent(limitName)}/resourceAvailability`,
    query,
  });
  return {
    used: typeof payload?.used === "number" ? payload.used : null,
    available: typeof payload?.available === "number" ? payload.available : null,
    fractionalAvailability: payload?.fractionalAvailability ?? null,
    fractionalUsage: payload?.fractionalUsage ?? null,
  };
}

/**
 * 配額查詢：服務 → limitDefinitions + limitValues 合併，再批次補使用量。
 * 各服務無權限屬常態，逐一 catch 並記 warnings。
 * @param {{ account: object, privateKeyPem: string }} ctx
 * @param {{ region?: string, service?: string }} [options]
 */
export async function queryLimits(ctx, options = {}) {
  const { region, service } = options;
  const api = request(withRegion(ctx, region), "limits");
  const warnings = [];
  const services = await listLimitServices(ctx, region).catch(() => []);
  const target = String(service || "").trim();
  const targets = target
    ? [target]
    : ["compute", ...services.filter(name => name !== "compute")].slice(0, 6);

  const fetchService = async (serviceName) => {
    try {
      const [definitions, values] = await Promise.all([
        listAll(page => api({
          method: "GET",
          path: "/20190729/limitDefinitions",
          query: { compartmentId: ctx.account.compartmentOcid, serviceName, limit: "100", ...(page ? { page } : {}) },
        })),
        listAll(page => api({
          method: "GET",
          path: "/20190729/limitValues",
          query: { compartmentId: ctx.account.compartmentOcid, serviceName, limit: "100", ...(page ? { page } : {}) },
        })),
      ]);
      const defMap = new Map();
      for (const def of definitions) {
        if (def?.name) defMap.set(String(def.name), def);
      }
      const rows = new Map();
      for (const value of values) {
        const name = String(value?.name || "");
        if (!name) continue;
        const ad = String(value?.availabilityDomain || "");
        const key = `${name}::${ad}`;
        if (rows.has(key)) continue;
        const def = defMap.get(name);
        rows.set(key, {
          serviceName: String(def?.serviceName || serviceName),
          name,
          description: String(def?.description || ""),
          scopeType: String(def?.scopeType || value?.scopeType || ""),
          availabilityDomain: ad,
          value: Number(value?.value || 0),
          used: null,
          available: null,
        });
      }
      for (const [name, def] of defMap) {
        if ([...rows.values()].some(row => row.name === name)) continue;
        rows.set(`${name}::`, {
          serviceName: String(def?.serviceName || serviceName),
          name,
          description: String(def?.description || ""),
          scopeType: String(def?.scopeType || ""),
          availabilityDomain: "",
          value: 0,
          used: null,
          available: null,
        });
      }
      return [...rows.values()];
    } catch (error) {
      warnings.push(`${serviceName}：${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  };

  const collected = [];
  const batchSize = 6;
  for (let i = 0; i < targets.length; i += batchSize) {
    const batch = targets.slice(i, i + batchSize);
    const results = await Promise.all(batch.map(name => fetchService(name)));
    for (const list of results) collected.push(...list);
  }

  // 使用量查詢成本較高：只補前 30 條，其餘維持 null（UI 顯示 —）
  const usageTargets = collected.slice(0, 30);
  for (let i = 0; i < usageTargets.length; i += 8) {
    const batch = usageTargets.slice(i, i + 8);
    await Promise.all(batch.map(async (row) => {
      try {
        const availability = await getResourceAvailability(ctx, {
          serviceName: row.serviceName,
          limitName: row.name,
          availabilityDomain: row.availabilityDomain || undefined,
          region,
        });
        row.used = availability.used;
        row.available = availability.available;
      } catch {
        // 單筆使用量失敗不影響其他列
      }
    }));
  }

  collected.sort((a, b) => a.serviceName.localeCompare(b.serviceName)
    || a.name.localeCompare(b.name)
    || a.availabilityDomain.localeCompare(b.availabilityDomain));

  return { rows: collected, services, warnings };
}
