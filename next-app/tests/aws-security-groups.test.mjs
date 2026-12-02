import assert from "node:assert/strict";
import test from "node:test";

import {
  buildAuthorizeRuleParams,
  buildModifyRuleParams,
  createSecurityGroup,
  deleteSecurityGroup,
  listSecurityGroups,
  parseSecurityGroupRulesXml,
  parseSecurityGroupsXml,
  validateRuleInput,
  SecurityGroupInputError,
} from "../src/server/utils/aws-security-groups.js";

const aws = { AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test" };

test("security group create and delete use required flat EC2 Query parameters", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (_url, init) => {
    const params = new URLSearchParams(init.body);
    calls.push(params);
    return new Response(params.get("Action") === "CreateSecurityGroup"
      ? "<CreateSecurityGroupResponse><groupId>sg-a1</groupId></CreateSecurityGroupResponse>"
      : "<DeleteSecurityGroupResponse/>");
  };
  try {
    const group = await createSecurityGroup(aws, "us-east-1", { vpcId: "vpc-123", name: "web", description: "Web group" });
    await deleteSecurityGroup(aws, "us-east-1", group.groupId);
    assert.deepEqual(group, { groupId: "sg-a1", name: "web", description: "Web group", vpcId: "vpc-123" });
    assert.equal(calls[0].get("Action"), "CreateSecurityGroup");
    assert.equal(calls[0].get("GroupName"), "web");
    assert.equal(calls[0].get("GroupDescription"), "Web group");
    assert.equal(calls[0].get("VpcId"), "vpc-123");
    assert.equal(calls[1].get("Action"), "DeleteSecurityGroup");
    assert.equal(calls[1].get("GroupId"), "sg-a1");
  } finally { globalThis.fetch = originalFetch; }
});

test("security group parsers preserve IPv4, IPv6, prefix-list and referenced-group rules", () => {
  const groups = parseSecurityGroupsXml(`<DescribeSecurityGroupsResponse><securityGroupInfo><item><groupId>sg-a1</groupId><groupName>web</groupName><groupDescription>Web &amp; app</groupDescription><vpcId>vpc-123</vpcId></item></securityGroupInfo></DescribeSecurityGroupsResponse>`);
  assert.deepEqual(groups, [{ groupId: "sg-a1", name: "web", description: "Web & app", vpcId: "vpc-123", isDefault: false, rules: [] }]);
  const rules = parseSecurityGroupRulesXml(`<DescribeSecurityGroupRulesResponse><securityGroupRuleSet><item><securityGroupRuleId>sgr-a1</securityGroupRuleId><groupId>sg-a1</groupId><isEgress>false</isEgress><ipProtocol>tcp</ipProtocol><fromPort>443</fromPort><toPort>443</toPort><cidrIpv4>192.0.2.0/24</cidrIpv4></item><item><securityGroupRuleId>sgr-a2</securityGroupRuleId><isEgress>true</isEgress><ipProtocol>-1</ipProtocol><cidrIpv6>2001:db8::/32</cidrIpv6></item><item><securityGroupRuleId>sgr-a3</securityGroupRuleId><isEgress>false</isEgress><ipProtocol>tcp</ipProtocol><fromPort>443</fromPort><toPort>443</toPort><prefixListId>pl-123</prefixListId></item><item><securityGroupRuleId>sgr-a4</securityGroupRuleId><isEgress>false</isEgress><ipProtocol>tcp</ipProtocol><referencedGroupInfo><groupId>sg-b2</groupId><userId>123456789012</userId></referencedGroupInfo></item></securityGroupRuleSet></DescribeSecurityGroupRulesResponse>`);
  assert.deepEqual(rules.map(({ targetType, target, ownerId, direction }) => ({ targetType, target, ownerId, direction })), [
    { targetType: "ipv4", target: "192.0.2.0/24", ownerId: "", direction: "ingress" },
    { targetType: "ipv6", target: "2001:db8::/32", ownerId: "", direction: "egress" },
    { targetType: "prefix-list", target: "pl-123", ownerId: "", direction: "ingress" },
    { targetType: "security-group", target: "sg-b2", ownerId: "123456789012", direction: "ingress" },
  ]);
});

test("security groups and rules paginate and retain the group association", async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (_url, init) => {
    const params = new URLSearchParams(init.body);
    requests.push(params);
    if (params.get("Action") === "DescribeSecurityGroups") {
      return new Response(params.get("NextToken")
        ? `<DescribeSecurityGroupsResponse><securityGroupInfo><item><groupId>sg-b2</groupId><groupName>second</groupName><groupDescription>Second</groupDescription><vpcId>vpc-123</vpcId></item></securityGroupInfo></DescribeSecurityGroupsResponse>`
        : `<DescribeSecurityGroupsResponse><securityGroupInfo><item><groupId>sg-a1</groupId><groupName>first</groupName><groupDescription>First</groupDescription><vpcId>vpc-123</vpcId></item></securityGroupInfo><nextToken>groups-next</nextToken></DescribeSecurityGroupsResponse>`);
    }
    return new Response(params.get("NextToken")
      ? `<DescribeSecurityGroupRulesResponse><securityGroupRuleSet><item><securityGroupRuleId>sgr-b2</securityGroupRuleId><groupId>sg-b2</groupId><isEgress>false</isEgress><ipProtocol>udp</ipProtocol><fromPort>53</fromPort><toPort>53</toPort><cidrIpv4>0.0.0.0/0</cidrIpv4></item></securityGroupRuleSet></DescribeSecurityGroupRulesResponse>`
      : `<DescribeSecurityGroupRulesResponse><securityGroupRuleSet><item><securityGroupRuleId>sgr-a1</securityGroupRuleId><groupId>sg-a1</groupId><isEgress>true</isEgress><ipProtocol>-1</ipProtocol><cidrIpv4>0.0.0.0/0</cidrIpv4></item></securityGroupRuleSet><nextToken>rules-next</nextToken></DescribeSecurityGroupRulesResponse>`);
  };
  try {
    const groups = await listSecurityGroups(aws, "us-east-1", "vpc-123");
    assert.deepEqual(groups.map((group) => [group.groupId, group.rules[0]?.ruleId]), [["sg-a1", "sgr-a1"], ["sg-b2", "sgr-b2"]]);
    assert.equal(requests.length, 4);
    assert.equal(requests[0].get("Filter.1.Name"), "vpc-id");
    assert.equal(requests[0].get("Filter.1.Value.1"), "vpc-123");
    assert.equal(requests[0].get("MaxResults"), "1000");
    assert.equal(requests.find((params) => params.get("Action") === "DescribeSecurityGroups" && params.has("NextToken"))?.get("NextToken"), "groups-next");
  } finally { globalThis.fetch = originalFetch; }
});

test("security group rule requests use EC2 Query flat dotted fields", () => {
  assert.deepEqual(buildAuthorizeRuleParams("sg-a1", { direction: "ingress", protocol: "tcp", fromPort: 443, toPort: 443, targetType: "security-group", target: "sg-b2", ownerId: "123456789012", description: "HTTPS" }), {
    GroupId: "sg-a1", "IpPermissions.1.IpProtocol": "tcp", "IpPermissions.1.FromPort": 443, "IpPermissions.1.ToPort": 443,
    "IpPermissions.1.UserIdGroupPairs.1.GroupId": "sg-b2", "IpPermissions.1.UserIdGroupPairs.1.UserId": "123456789012", "IpPermissions.1.UserIdGroupPairs.1.Description": "HTTPS",
  });
  assert.deepEqual(buildModifyRuleParams("sg-a1", { ruleId: "sgr-a1", protocol: "tcp", fromPort: 80, toPort: 80, targetType: "ipv4", target: "192.0.2.0/24", description: "HTTP" }), {
    GroupId: "sg-a1", "SecurityGroupRule.1.SecurityGroupRuleId": "sgr-a1", "SecurityGroupRule.1.SecurityGroupRule.IpProtocol": "tcp",
    "SecurityGroupRule.1.SecurityGroupRule.FromPort": 80, "SecurityGroupRule.1.SecurityGroupRule.ToPort": 80,
    "SecurityGroupRule.1.SecurityGroupRule.CidrIpv4": "192.0.2.0/24", "SecurityGroupRule.1.SecurityGroupRule.Description": "HTTP",
  });
  assert.deepEqual(buildAuthorizeRuleParams("sg-a1", { direction: "egress", protocol: "-1", targetType: "ipv6", target: "2001:db8::/32" }), {
    GroupId: "sg-a1", "IpPermissions.1.IpProtocol": "-1", "IpPermissions.1.Ipv6Ranges.1.CidrIpv6": "2001:db8::/32",
  });
  assert.deepEqual(buildAuthorizeRuleParams("sg-a1", { direction: "ingress", protocol: "tcp", fromPort: 443, toPort: 443, targetType: "prefix-list", target: "pl-123" }), {
    GroupId: "sg-a1", "IpPermissions.1.IpProtocol": "tcp", "IpPermissions.1.FromPort": 443, "IpPermissions.1.ToPort": 443,
    "IpPermissions.1.PrefixListIds.1.PrefixListId": "pl-123",
  });
});

test("security group rule validation rejects malformed targets and ports", () => {
  assert.throws(() => validateRuleInput({ direction: "ingress", protocol: "tcp", fromPort: 443, toPort: 443, targetType: "ipv4", target: "not-cidr" }), SecurityGroupInputError);
  assert.throws(() => validateRuleInput({ direction: "ingress", protocol: "udp", fromPort: 50000, toPort: 80, targetType: "ipv4", target: "192.0.2.0/24" }), SecurityGroupInputError);
  assert.throws(() => validateRuleInput({ direction: "ingress", protocol: "tcp", fromPort: 443, toPort: 443, targetType: "ipv4", target: "192.0.2.0/24", ruleId: "bad" }, { requireRuleId: true }), SecurityGroupInputError);
  assert.equal(validateRuleInput({ direction: "egress", protocol: "-1", targetType: "ipv6", target: "2001:db8::/32" }), true);
});
