import assert from "node:assert/strict";
import test from "node:test";

import {
  clearRegionCidrCache,
  fetchRegionCidrs,
  ipInCidrs,
  ipToLong,
} from "../src/server/utils/oci-cidr.js";

test("ipToLong 轉換與格式驗證", () => {
  assert.equal(ipToLong("0.0.0.0"), 0);
  assert.equal(ipToLong("255.255.255.255"), 4294967295);
  assert.equal(ipToLong("203.0.113.10"), (203 * 256 ** 3) + (0 * 256 ** 2) + (113 * 256) + 10);
  assert.equal(ipToLong("1.2.3"), -1);
  assert.equal(ipToLong("1.2.3.4.5"), -1);
  assert.equal(ipToLong("1.2.3.256"), -1);
  assert.equal(ipToLong("1.2.3.a"), -1);
  assert.equal(ipToLong(""), -1);
});

test("ipInCidrs 涵蓋 /0、/32、跨八位元與無效輸入", () => {
  // 空清單＝不限制
  assert.equal(ipInCidrs("198.51.100.7", []), true);
  assert.equal(ipInCidrs("198.51.100.7", null), true);

  // 基本網段
  assert.equal(ipInCidrs("203.0.113.10", ["203.0.113.0/24"]), true);
  assert.equal(ipInCidrs("203.0.114.10", ["203.0.113.0/24"]), false);

  // /32 僅單一位址
  assert.equal(ipInCidrs("203.0.113.7", ["203.0.113.7/32"]), true);
  assert.equal(ipInCidrs("203.0.113.8", ["203.0.113.7/32"]), false);

  // /0 全網
  assert.equal(ipInCidrs("8.8.8.8", ["0.0.0.0/0"]), true);

  // 跨八位元的網段（10.0.0.0/8 → 10.255.255.255）
  assert.equal(ipInCidrs("10.255.255.255", ["10.0.0.0/8"]), true);
  assert.equal(ipInCidrs("11.0.0.0", ["10.0.0.0/8"]), false);

  // 多個網段任一命中
  assert.equal(ipInCidrs("192.0.2.5", ["203.0.113.0/24", "192.0.2.0/24"]), true);

  // 無效輸入不命中
  assert.equal(ipInCidrs("not-an-ip", ["0.0.0.0/0"]), false);
  assert.equal(ipInCidrs("203.0.113.10", ["bad-cidr"]), false);
  assert.equal(ipInCidrs("203.0.113.10", ["203.0.113.0/33"]), false);
});

test("fetchRegionCidrs 依 region 過濾並快取結果", async () => {
  clearRegionCidrCache();
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return {
      ok: true,
      json: async () => ({
        last_updated_timestamp: "2026-01-01T00:00:00Z",
        regions: [
          { region: "ap-tokyo-1", cidrs: [{ cidr: "203.0.113.0/24" }, { cidr: "198.51.100.0/24" }] },
          { region: "us-ashburn-1", cidrs: [{ cidr: "192.0.2.0/24" }] },
        ],
      }),
    };
  };

  const result = await fetchRegionCidrs("ap-tokyo-1", fetchImpl);
  assert.deepEqual(result.cidrs, ["203.0.113.0/24", "198.51.100.0/24"]);
  assert.equal(result.updatedAt, "2026-01-01T00:00:00Z");
  assert.equal(calls, 1);

  // 第二次讀快取，不再打 fetch
  const cached = await fetchRegionCidrs("ap-tokyo-1", fetchImpl);
  assert.deepEqual(cached.cidrs, result.cidrs);
  assert.equal(calls, 1);

  // 未訂閱的區域回空清單
  clearRegionCidrCache();
  const unknown = await fetchRegionCidrs("eu-zurich-1", fetchImpl);
  assert.deepEqual(unknown.cidrs, []);
});

test("fetchRegionCidrs 拒絕無效 region 與非 2xx 回應", async () => {
  clearRegionCidrCache();
  await assert.rejects(() => fetchRegionCidrs("", async () => ({ ok: true, json: async () => ({}) })), /region/);
  await assert.rejects(
    () => fetchRegionCidrs("ap-tokyo-1", async () => ({ ok: false, status: 503, json: async () => ({}) })),
    /HTTP 503/,
  );
});
