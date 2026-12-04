import assert from "node:assert/strict";
import test from "node:test";

import {
  collectInstancesPages,
  listAllInstances,
} from "../src/server/utils/oci-compute.js";
import { toOciAccountHttpError } from "../src/server/utils/oci-account.js";
import { replaceCachedOciInstances } from "../src/server/utils/db.js";

/** 產生測試用臨時 RSA PKCS#8 PEM 私鑰（供真實簽章流程使用）。 */
async function generateTestPem() {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const b64 = Buffer.from(pkcs8).toString("base64");
  return `-----BEGIN PRIVATE KEY-----\n${b64.match(/.{1,64}/g).join("\n")}\n-----END PRIVATE KEY-----`;
}

const TEST_ACCOUNT = {
  tenancyOcid: "ocid1.tenancy.oc1..aaaaexample",
  userOcid: "ocid1.user.oc1..aaaauser",
  fingerprint: "aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99",
  region: "ap-tokyo-1",
  compartmentOcid: "ocid1.compartment.oc1..aaaacomp",
};

/**
 * 最小 D1 mock：記錄每條 prepare 的 SQL 與 bind 參數，batch 直接回傳成功。
 * 足以斷言 replaceCachedOciInstances 產生的 SQL 與參數。
 */
function createDbMock() {
  const prepared = [];
  return {
    prepared,
    prepare(sql) {
      const statement = { sql, args: [] };
      const chain = {
        bind(...args) {
          statement.args = args;
          return chain;
        },
        all: async () => ({ results: [] }),
        first: async () => null,
        run: async () => ({ meta: { changes: 0 } }),
      };
      prepared.push(statement);
      return chain;
    },
    async batch(list) {
      return list.map(() => ({ meta: { changes: 0 } }));
    },
  };
}

test("replaceCachedOciInstances 帶 region 時只刪除該區並寫回同區", async () => {
  const db = createDbMock();
  const count = await replaceCachedOciInstances(db, 7, [
    {
      id: "ocid1.instance.oc1.ap-tokyo-1.a",
      region: "ap-tokyo-1",
      displayName: "tokyo-a",
      lifecycleState: "RUNNING",
      shape: "VM.Standard.A1.Flex",
      availabilityDomain: "AD-1",
      timeCreated: "2026-01-01T00:00:00Z",
    },
  ], { region: "ap-tokyo-1" });

  assert.equal(count, 1);
  assert.equal(db.prepared.length, 2);
  const [del, insert] = db.prepared;
  assert.equal(del.sql, "DELETE FROM oci_instance_cache WHERE oci_account_id = ?1 AND region = ?2");
  assert.deepEqual(del.args, [7, "ap-tokyo-1"]);
  assert.match(insert.sql, /INSERT INTO oci_instance_cache/);
  assert.equal(insert.args[0], 7);
  assert.equal(insert.args[1], "ap-tokyo-1");
  assert.equal(insert.args[2], "ocid1.instance.oc1.ap-tokyo-1.a");
});

test("replaceCachedOciInstances 未指定 region 時維持整帳號替換", async () => {
  const db = createDbMock();
  await replaceCachedOciInstances(db, 7, [
    { id: "ocid1.instance.oc1.ap-osaka-1.a", region: "ap-osaka-1" },
  ]);

  const [del, insert] = db.prepared;
  assert.equal(del.sql, "DELETE FROM oci_instance_cache WHERE oci_account_id = ?1");
  assert.deepEqual(del.args, [7]);
  assert.equal(insert.args[1], "ap-osaka-1");
});

test("toOciAccountHttpError 保留 OciApiError 的 4xx 狀態碼並降級未知錯誤", () => {
  const notFound = new Error("找不到執行個體");
  notFound.statusCode = 404;
  assert.deepEqual(toOciAccountHttpError(notFound), {
    status: 404,
    body: { error: "找不到執行個體" },
  });

  const badRequest = new Error("");
  badRequest.statusCode = 400;
  assert.deepEqual(toOciAccountHttpError(badRequest), {
    status: 400,
    body: { error: "OCI 請求失敗" },
  });

  const unknown = toOciAccountHttpError(new Error("boom"));
  assert.equal(unknown.status, 500);
  assert.equal(unknown.body.error, "boom");
});

test("collectInstancesPages 跟隨兩頁權杖合併結果", async () => {
  const requested = [];
  const result = await collectInstancesPages(async (page) => {
    requested.push(page);
    if (page === null) return { items: [{ id: "a" }, { id: "b" }], nextPage: "token-1" };
    if (page === "token-1") return { items: [{ id: "c" }], nextPage: null };
    throw new Error(`unexpected page: ${page}`);
  });

  assert.deepEqual(requested, [null, "token-1"]);
  assert.deepEqual(result.items.map(item => item.id), ["a", "b", "c"]);
  assert.equal(result.pages, 2);
  assert.equal(result.truncated, false);
});

test("collectInstancesPages 達頁數上限時停止並標記截斷", async () => {
  let calls = 0;
  const result = await collectInstancesPages(async () => {
    calls += 1;
    return { items: [{ id: `i${calls}` }], nextPage: `token-${calls}` };
  }, { maxPages: 3 });

  assert.equal(calls, 3);
  assert.equal(result.pages, 3);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.items.map(item => item.id), ["i1", "i2", "i3"]);
});

test("listAllInstances 以 opc-next-page 續頁並把 page 帶入查詢", async () => {
  const pem = await generateTestPem();
  const originalFetch = globalThis.fetch;
  const seenPages = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(String(url));
    const page = parsed.searchParams.get("page");
    seenPages.push(page);
    const headers = { "content-type": "application/json" };
    if (page === null) headers["opc-next-page"] = "next-token";
    const items = page === null
      ? [{ id: "ocid1.instance.oc1.ap-tokyo-1.a" }]
      : [{ id: "ocid1.instance.oc1.ap-tokyo-1.b" }];
    return new Response(JSON.stringify(items), { status: 200, headers });
  };

  try {
    const ctx = { account: TEST_ACCOUNT, privateKeyPem: pem };
    const result = await listAllInstances(ctx, { maxPages: 5 });
    assert.deepEqual(seenPages, [null, "next-token"]);
    assert.deepEqual(result.items.map(item => item.id), [
      "ocid1.instance.oc1.ap-tokyo-1.a",
      "ocid1.instance.oc1.ap-tokyo-1.b",
    ]);
    assert.equal(result.pages, 2);
    assert.equal(result.truncated, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
