import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync } from "node:crypto";
import {
  buildSecurityRule,
  editSecurityRuleByKey,
  listSecurityLists,
  listSubnets,
  listVcns,
  removeSecurityRuleByKey,
  securityRuleKey,
  toSecurityRuleView,
} from "../src/server/utils/oci-network.js";

const TEST_ACCOUNT = {
  tenancyOcid: "ocid1.tenancy.oc1..example",
  userOcid: "ocid1.user.oc1..example",
  fingerprint: "aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99",
  region: "ap-tokyo-1",
  compartmentOcid: "ocid1.compartment.oc1..example",
};

/** 產生測試用臨時 RSA PKCS#8 PEM 私鑰。 */
function testPem() {
  return generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
}

test("buildSecurityRule 組出 TCP 入站規則（埠範圍）", () => {
  const rule = buildSecurityRule(
    { protocol: "tcp", cidr: "0.0.0.0/0", portMin: 22, portMax: 22, description: "SSH" },
    "ingress",
  );
  assert.equal(rule.protocol, "6");
  assert.equal(rule.source, "0.0.0.0/0");
  assert.equal(rule.sourceType, "CIDR_BLOCK");
  assert.deepEqual(rule.tcpOptions, { destinationPortRange: { min: 22, max: 22 } });
  assert.equal(rule.description, undefined);
  assert.equal(rule.destination, undefined);
});

test("buildSecurityRule 組出 UDP 出站規則，未填埠時預設全範圍", () => {
  const rule = buildSecurityRule({ protocol: "udp", cidr: "10.0.0.0/8" }, "egress");
  assert.equal(rule.protocol, "17");
  assert.equal(rule.destination, "10.0.0.0/8");
  assert.equal(rule.destinationType, "CIDR_BLOCK");
  assert.deepEqual(rule.udpOptions, { destinationPortRange: { min: 0, max: 65535 } });
  assert.equal(rule.source, undefined);
});

test("buildSecurityRule 支援 ICMP 與 all 協議", () => {
  const icmp = buildSecurityRule({ protocol: "icmp", cidr: "::/0", icmpType: 3, icmpCode: 4 }, "ingress");
  assert.equal(icmp.protocol, "1");
  assert.deepEqual(icmp.icmpOptions, { type: 3, code: 4 });

  const any = buildSecurityRule({ protocol: "all", cidr: "0.0.0.0/0" }, "ingress");
  assert.equal(any.protocol, "all");
  assert.equal(any.tcpOptions, undefined);
});

test("buildSecurityRule 拒絕無效協議、CIDR 與埠範圍", () => {
  assert.throws(() => buildSecurityRule({ protocol: "sctp", cidr: "0.0.0.0/0" }, "ingress"), /協議/);
  assert.throws(() => buildSecurityRule({ protocol: "tcp", cidr: "not-cidr" }, "ingress"), /CIDR/);
  assert.throws(
    () => buildSecurityRule({ protocol: "tcp", cidr: "0.0.0.0/0", portMin: 100, portMax: 50 }, "ingress"),
    /埠範圍/,
  );
  assert.throws(
    () => buildSecurityRule({ protocol: "tcp", cidr: "0.0.0.0/0", portMin: 70000 }, "ingress"),
    /埠範圍/,
  );
});

test("buildSecurityRule 序列化 Service CIDR，保留 CIDR 目標型別", () => {
  const serviceIngress = buildSecurityRule({ protocol: "tcp", cidr: "All iad Services In Oracle Services Network", targetType: "SERVICE_CIDR_BLOCK", portMin: 443, portMax: 443 }, "ingress");
  assert.equal(serviceIngress.source, "All iad Services In Oracle Services Network");
  assert.equal(serviceIngress.sourceType, "SERVICE_CIDR_BLOCK");
  assert.equal(serviceIngress.description, undefined);

  const serviceEgress = buildSecurityRule({ protocol: "all", cidr: "All iad Services In Oracle Services Network", targetType: "SERVICE_CIDR_BLOCK" }, "egress");
  assert.equal(serviceEgress.destinationType, "SERVICE_CIDR_BLOCK");

  const cidr = buildSecurityRule({ protocol: "all", cidr: "2001:db8::/32" }, "ingress");
  assert.equal(cidr.sourceType, "CIDR_BLOCK");
});

test("buildSecurityRule 支援 ICMPv6 與自訂協議並拒絕無效值", () => {
  const icmpv6 = buildSecurityRule({ protocol: "58", cidr: "::/0", icmpType: 128, icmpCode: 0, stateless: true }, "ingress");
  assert.equal(icmpv6.protocol, "58");
  assert.deepEqual(icmpv6.icmpOptions, { type: 128, code: 0 });
  assert.equal(icmpv6.isStateless, true);

  assert.equal(buildSecurityRule({ protocol: 0, cidr: "0.0.0.0/0" }, "egress").protocol, "0");
  assert.throws(() => buildSecurityRule({ protocol: "256", cidr: "0.0.0.0/0" }, "ingress"), /協議/);
  assert.throws(() => buildSecurityRule({ protocol: "58", cidr: "::/0", icmpType: 256 }, "ingress"), /ICMP/);
});

test("buildSecurityRule 拒絕 Security List 的 NSG 來源或目標型別", () => {
  assert.throws(() => buildSecurityRule({ protocol: "all", cidr: "ocid1.networksecuritygroup.test", targetType: "NETWORK_SECURITY_GROUP" }, "ingress"), /安全清單/);
  assert.throws(() => buildSecurityRule({ protocol: "all", cidr: "ocid1.networksecuritygroup.test", destinationType: "NETWORK_SECURITY_GROUP" }, "egress"), /安全清單/);
});

test("securityRuleKey 對相同語意規則產生一致鍵、不同規則不同鍵", () => {
  const a = buildSecurityRule({ protocol: "tcp", cidr: "0.0.0.0/0", portMin: 443, portMax: 443 }, "ingress");
  const b = buildSecurityRule({ protocol: "6", cidr: "0.0.0.0/0", portMin: 443, portMax: 443 }, "ingress");
  assert.equal(securityRuleKey(a), securityRuleKey(b));

  const c = buildSecurityRule({ protocol: "tcp", cidr: "0.0.0.0/0", portMin: 80, portMax: 80 }, "ingress");
  assert.notEqual(securityRuleKey(a), securityRuleKey(c));

  // 入站／出站即使欄位相同也視為不同鍵
  const egress = buildSecurityRule({ protocol: "tcp", cidr: "0.0.0.0/0", portMin: 443, portMax: 443 }, "egress");
  assert.notEqual(securityRuleKey(a), securityRuleKey(egress));

  // 不同 CIDR 不同鍵
  const d = buildSecurityRule({ protocol: "tcp", cidr: "10.0.0.0/8", portMin: 443, portMax: 443 }, "ingress");
  assert.notEqual(securityRuleKey(a), securityRuleKey(d));

  // stateful 與 stateless 即使其餘欄位相同也必須是不同的鍵
  const stateless = buildSecurityRule({ protocol: "tcp", cidr: "0.0.0.0/0", portMin: 443, portMax: 443, stateless: true }, "ingress");
  assert.notEqual(securityRuleKey(a), securityRuleKey(stateless));
});

test("toSecurityRuleView 帶出可用於定位的 ruleKey", () => {
  const rule = buildSecurityRule({ protocol: "tcp", cidr: "0.0.0.0/0", portMin: 443, portMax: 443, stateless: true }, "ingress");
  const view = toSecurityRuleView(rule, "ingress");
  assert.equal(view.ruleKey, securityRuleKey(rule));
  assert.equal(view.stateless, true);
  assert.equal(view.direction, "ingress");
});

test("editSecurityRuleByKey／removeSecurityRuleByKey 以規則鍵定位且找不到時回 409", async () => {
  const ingress = [
    { protocol: "6", source: "10.0.0.0/8", tcpOptions: { destinationPortRange: { min: 80, max: 80 } } },
    { protocol: "17", source: "192.168.0.0/16", udpOptions: { destinationPortRange: { min: 53, max: 53 } } },
  ];
  const egress = [{ protocol: "all", destination: "0.0.0.0/0", isStateless: true }];
  const puts = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    if (init.method === "GET") return new Response(JSON.stringify({ ingressSecurityRules: ingress, egressSecurityRules: egress }));
    puts.push(JSON.parse(init.body));
    return new Response("{}", { status: 200 });
  };
  const ctx = { account: TEST_ACCOUNT, privateKeyPem: testPem() };
  const targetKey = securityRuleKey(ingress[0]);
  try {
    await editSecurityRuleByKey(ctx, "ocid1.securitylist.test", "ingress", targetKey, {
      protocol: "tcp", cidr: "10.1.0.0/16", portMin: 443, portMax: 443, stateless: true,
    });
    await removeSecurityRuleByKey(ctx, "ocid1.securitylist.test", "ingress", securityRuleKey(ingress[1]));

    const notFound = (statusCode) => (error) => error.statusCode === statusCode && /規則已變更/.test(error.message);
    await assert.rejects(editSecurityRuleByKey(ctx, "ocid1.securitylist.test", "ingress", "missing-key", {}), notFound(409));
    await assert.rejects(removeSecurityRuleByKey(ctx, "ocid1.securitylist.test", "ingress", "missing-key"), notFound(409));
    await assert.rejects(editSecurityRuleByKey(ctx, "ocid1.securitylist.test", "invalid", targetKey, {}), /方向/);
    await assert.rejects(removeSecurityRuleByKey(ctx, "ocid1.securitylist.test", "invalid", targetKey), /方向/);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(puts.length, 2);
  assert.deepEqual(puts[0].ingressSecurityRules[0], {
    protocol: "6", isStateless: true, tcpOptions: { destinationPortRange: { min: 443, max: 443 } },
    source: "10.1.0.0/16", sourceType: "CIDR_BLOCK",
  });
  assert.deepEqual(puts[0].ingressSecurityRules[1], ingress[1]);
  assert.deepEqual(puts[0].egressSecurityRules, egress);
  assert.deepEqual(puts[1].ingressSecurityRules, [ingress[0]]);
});

test("listSecurityLists／listVcns／listSubnets 合併所有分頁並帶 limit=1000", async () => {
  const pages = {
    "/20160918/securityLists": [[{ id: "sl-1" }], [{ id: "sl-2" }]],
    "/20160918/vcns": [[{ id: "vcn-1" }], [{ id: "vcn-2" }]],
    "/20160918/subnets": [[{ id: "subnet-1" }], [{ id: "subnet-2" }]],
  };
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const parsed = new URL(String(url));
    const page = parsed.searchParams.get("page");
    calls.push({ pathname: parsed.pathname, page, limit: parsed.searchParams.get("limit") });
    const index = page ? 1 : 0;
    const headers = index === 0 ? { "opc-next-page": `${parsed.pathname}-page-2` } : {};
    return new Response(JSON.stringify(pages[parsed.pathname][index]), { status: 200, headers });
  };
  const ctx = { account: TEST_ACCOUNT, privateKeyPem: testPem() };
  try {
    const lists = await listSecurityLists(ctx);
    const vcns = await listVcns(ctx);
    const subnets = await listSubnets(ctx);

    assert.deepEqual(lists.items.map(item => item.id), ["sl-1", "sl-2"]);
    assert.deepEqual(vcns.items.map(item => item.id), ["vcn-1", "vcn-2"]);
    assert.deepEqual(subnets.items.map(item => item.id), ["subnet-1", "subnet-2"]);
    assert.equal(lists.nextPage, null);
    assert.equal(vcns.nextPage, null);
    assert.equal(subnets.nextPage, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(calls.length, 6);
  assert.equal(calls.every(call => call.limit === "1000"), true);
  // 第二頁必須沿用 opc-next-page 提供的游標
  assert.equal(calls[1].page, "/20160918/securityLists-page-2");
  assert.equal(calls[3].page, "/20160918/vcns-page-2");
  assert.equal(calls[5].page, "/20160918/subnets-page-2");
});
