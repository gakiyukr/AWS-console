import assert from "node:assert/strict";
import test from "node:test";

import { buildSecurityRule, securityRuleKey } from "../src/server/utils/oci-network.js";

test("buildSecurityRule 組出 TCP 入站規則（埠範圍）", () => {
  const rule = buildSecurityRule(
    { protocol: "tcp", cidr: "0.0.0.0/0", portMin: 22, portMax: 22, description: "SSH" },
    "ingress",
  );
  assert.equal(rule.protocol, "6");
  assert.equal(rule.source, "0.0.0.0/0");
  assert.equal(rule.sourceType, "CIDR_BLOCK");
  assert.deepEqual(rule.tcpOptions, { destinationPortRange: { min: 22, max: 22 } });
  assert.equal(rule.description, "SSH");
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
});
