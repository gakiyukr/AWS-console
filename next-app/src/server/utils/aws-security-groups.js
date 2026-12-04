import { ec2Query } from "./aws-query.js";
import { childrenNamed, firstChildNamed, firstText, parseXml } from "./xml.js";

const RULE_ID_PATTERN = /^sgr-[0-9a-f]{1,17}$/;

export class SecurityGroupInputError extends Error {
  constructor(message) { super(message); this.name = "SecurityGroupInputError"; this.statusCode = 400; }
}

const items = (parent, name) => childrenNamed(firstChildNamed(parent, name), "item");
const text = (node, key) => firstText(node, key);
const optionalNumber = (value) => value === "" ? null : Number(value);

export function parseSecurityGroupsXml(xml) {
  const root = firstChildNamed(parseXml(xml), "DescribeSecurityGroupsResponse");
  return items(root, "securityGroupInfo").map((group) => ({
    groupId: text(group, "groupId"),
    name: text(group, "groupName"),
    description: text(group, "groupDescription"),
    vpcId: text(group, "vpcId"),
    isDefault: text(group, "groupName") === "default",
    rules: [],
  }));
}

export function parseSecurityGroupRulesXml(xml) {
  const root = firstChildNamed(parseXml(xml), "DescribeSecurityGroupRulesResponse");
  return items(root, "securityGroupRuleSet").map((rule) => {
    const ipv4 = text(rule, "cidrIpv4");
    const ipv6 = text(rule, "cidrIpv6");
    const prefixList = text(rule, "prefixListId");
    const group = firstChildNamed(rule, "referencedGroupInfo");
    let targetType = "security-group";
    let target = text(group, "groupId");
    let ownerId = text(group, "userId");
    if (ipv4) { targetType = "ipv4"; target = ipv4; ownerId = ""; }
    else if (ipv6) { targetType = "ipv6"; target = ipv6; ownerId = ""; }
    else if (prefixList) { targetType = "prefix-list"; target = prefixList; ownerId = ""; }
    return {
      ruleId: text(rule, "securityGroupRuleId"),
      direction: text(rule, "isEgress") === "true" ? "egress" : "ingress",
      protocol: text(rule, "ipProtocol"),
      fromPort: optionalNumber(text(rule, "fromPort")),
      toPort: optionalNumber(text(rule, "toPort")),
      targetType,
      target,
      ownerId,
      description: text(rule, "description"),
    };
  });
}

async function paginated(ec2, region, action, baseParams, resultKey) {
  const result = [];
  let token;
  do {
    const xml = await ec2Query(region, ec2, action, {
      ...baseParams,
      MaxResults: 1000,
      ...(token ? { NextToken: token } : {}),
    });
    const root = parseXml(xml);
    const response = firstChildNamed(root, `${action}Response`);
    if (resultKey === "groups") result.push(...parseSecurityGroupsXml(xml));
    else result.push(...parseSecurityGroupRulesWithGroupXml(xml));
    token = firstText(response, "nextToken") || undefined;
  } while (token);
  return result;
}

// DescribeSecurityGroupRules 僅支援 group-id／security-group-rule-id／tag 篩選，傳 vpc-id 會 400；
// 因此規則改以群組 ID 分批查詢（AWS 單一查詢最多 100 個值），無群組時退回全量查詢。
const RULE_GROUP_FILTER_BATCH = 100;

function groupIdFilterParams(groupIds) {
  return {
    "Filter.1.Name": "group-id",
    ...Object.fromEntries(groupIds.map((groupId, index) => [`Filter.1.Value.${index + 1}`, groupId])),
  };
}

async function listSecurityGroupRules(ec2, region, groupIds) {
  if (groupIds.length === 0) return paginated(ec2, region, "DescribeSecurityGroupRules", {}, "rules");
  const rules = [];
  for (let start = 0; start < groupIds.length; start += RULE_GROUP_FILTER_BATCH) {
    const batch = groupIds.slice(start, start + RULE_GROUP_FILTER_BATCH);
    rules.push(...await paginated(ec2, region, "DescribeSecurityGroupRules", groupIdFilterParams(batch), "rules"));
  }
  return rules;
}

export async function listSecurityGroups(ec2, region, vpcId) {
  const groups = await paginated(ec2, region, "DescribeSecurityGroups", vpcId ? { "Filter.1.Name": "vpc-id", "Filter.1.Value.1": vpcId } : {}, "groups");
  const rules = await listSecurityGroupRules(ec2, region, groups.map((group) => group.groupId));
  const groupById = new Map(groups.map((group) => [group.groupId, group]));
  for (const rule of rules) {
    const group = groupById.get(rule._groupId);
    if (group) {
      const publicRule = { ...rule };
      delete publicRule._groupId;
      group.rules.push(publicRule);
    }
  }
  return groups;
}

export function parseSecurityGroupRulesWithGroupXml(xml) {
  const root = firstChildNamed(parseXml(xml), "DescribeSecurityGroupRulesResponse");
  const rawRules = items(root, "securityGroupRuleSet");
  return parseSecurityGroupRulesXml(xml).map((rule, index) => ({ ...rule, _groupId: text(rawRules[index], "groupId") }));
}


export function validateSecurityGroupId(value) {
  return typeof value === "string" && /^sg-[0-9a-f]{1,17}$/.test(value);
}

function isValidIpv4Cidr(value) {
  const [address, prefix, extra] = value.split("/");
  return extra === undefined && /^(?:\d{1,3}\.){3}\d{1,3}$/.test(address)
    && address.split(".").every((part) => Number(part) <= 255)
    && /^\d+$/.test(prefix) && Number(prefix) <= 32;
}

function isValidIpv6Cidr(value) {
  const [address, prefix, extra] = value.split("/");
  if (extra !== undefined || address.includes(":::") || !/^\d+$/.test(prefix) || !/^[0-9a-f:]+$/i.test(address) || Number(prefix) > 128) return false;
  if ((address.startsWith(":") && !address.startsWith("::")) || (address.endsWith(":") && !address.endsWith("::"))) return false;
  if ((address.match(/::/g) || []).length > 1) return false;
  const compressed = address.includes("::");
  const parts = address.split(":").filter(Boolean);
  return parts.every((part) => part.length <= 4) && (compressed ? parts.length < 8 : parts.length === 8);
}

export function validateRuleInput(input, { requireRuleId = false } = {}) {
  if (!input || !["ingress", "egress"].includes(input.direction)) throw new SecurityGroupInputError("方向必須是 ingress 或 egress");
  if (requireRuleId && !(typeof input.ruleId === "string" && RULE_ID_PATTERN.test(input.ruleId))) throw new SecurityGroupInputError("規則 ID 格式無效");
  const protocol = String(input.protocol ?? "");
  if (!/^(?:-1|tcp|udp|icmp|icmpv6|\d{1,3})$/.test(protocol) || (/^\d+$/.test(protocol) && Number(protocol) > 255)) throw new SecurityGroupInputError("通訊協定格式無效");
  if (!["ipv4", "ipv6", "prefix-list", "security-group"].includes(input.targetType)) throw new SecurityGroupInputError("目標類型無效");
  if (typeof input.target !== "string" || !input.target) throw new SecurityGroupInputError("目標不能為空");
  if (input.targetType === "ipv4" && !isValidIpv4Cidr(input.target)) throw new SecurityGroupInputError("IPv4 CIDR 格式無效");
  if (input.targetType === "ipv6" && !isValidIpv6Cidr(input.target)) throw new SecurityGroupInputError("IPv6 CIDR 格式無效");
  if (input.targetType === "prefix-list" && !/^pl-[0-9a-f]{1,17}$/.test(input.target)) throw new SecurityGroupInputError("Prefix list ID 格式無效");
  if (input.targetType === "security-group" && !validateSecurityGroupId(input.target)) throw new SecurityGroupInputError("安全群組 ID 格式無效");
  if (input.ownerId !== undefined && input.ownerId !== "" && !/^\d{12}$/.test(String(input.ownerId))) throw new SecurityGroupInputError("擁有者帳號 ID 格式無效");
  const needsPorts = ["tcp", "udp", "icmp", "icmpv6"].includes(protocol);
  if (needsPorts) {
    if (input.fromPort === undefined || input.fromPort === null || input.fromPort === "" || input.toPort === undefined || input.toPort === null || input.toPort === "") throw new SecurityGroupInputError("通訊埠或 ICMP 類型／代碼不可空白");
    const from = Number(input.fromPort), to = Number(input.toPort);
    const max = ["icmp", "icmpv6"].includes(protocol) ? 255 : 65535;
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < -1 || to < -1 || from > max || to > max || from > to) throw new SecurityGroupInputError("通訊埠或 ICMP 類型／代碼範圍無效");
  }
  if (input.description !== undefined && (typeof input.description !== "string" || input.description.length > 255)) throw new SecurityGroupInputError("規則描述最多 255 個字元");
  return true;
}

function ruleParams(input) {
  const rule = { IpProtocol: input.protocol };
  if (input.fromPort !== undefined && input.fromPort !== "") rule.FromPort = input.fromPort;
  if (input.toPort !== undefined && input.toPort !== "") rule.ToPort = input.toPort;
  if (input.targetType === "ipv4") rule.CidrIpv4 = input.target;
  if (input.targetType === "ipv6") rule.CidrIpv6 = input.target;
  if (input.targetType === "prefix-list") rule.PrefixListId = input.target;
  if (input.targetType === "security-group") {
    rule.ReferencedGroupId = input.target;
  }
  if (input.description) rule.Description = input.description;
  return rule;
}

export function buildAuthorizeRuleParams(groupId, input) {
  const params = { GroupId: groupId, "IpPermissions.1.IpProtocol": input.protocol };
  if (input.fromPort !== undefined && input.fromPort !== "") params["IpPermissions.1.FromPort"] = input.fromPort;
  if (input.toPort !== undefined && input.toPort !== "") params["IpPermissions.1.ToPort"] = input.toPort;
  const prefix = input.targetType === "ipv4" ? "IpRanges.1" : input.targetType === "ipv6" ? "Ipv6Ranges.1" : input.targetType === "prefix-list" ? "PrefixListIds.1" : "UserIdGroupPairs.1";
  const key = input.targetType === "ipv4" ? "CidrIp" : input.targetType === "ipv6" ? "CidrIpv6" : input.targetType === "prefix-list" ? "PrefixListId" : "GroupId";
  params[`IpPermissions.1.${prefix}.${key}`] = input.target;
  if (input.targetType === "security-group" && input.ownerId) params[`IpPermissions.1.${prefix}.UserId`] = input.ownerId;
  if (input.description) params[`IpPermissions.1.${prefix}.Description`] = input.description;
  return params;
}

export function buildModifyRuleParams(groupId, input) {
  const params = { GroupId: groupId, "SecurityGroupRule.1.SecurityGroupRuleId": input.ruleId };
  for (const [key, value] of Object.entries(ruleParams(input))) params[`SecurityGroupRule.1.SecurityGroupRule.${key}`] = value;
  return params;
}

export async function createSecurityGroup(ec2, region, { vpcId, name, description }) {
  const xml = await ec2Query(region, ec2, "CreateSecurityGroup", { VpcId: vpcId, GroupName: name, GroupDescription: description });
  return { groupId: firstText(firstChildNamed(parseXml(xml), "CreateSecurityGroupResponse"), "groupId"), name, description, vpcId };
}

export async function deleteSecurityGroup(ec2, region, groupId) {
  await ec2Query(region, ec2, "DeleteSecurityGroup", { GroupId: groupId });
}

export async function addSecurityGroupRule(ec2, region, groupId, input) {
  validateRuleInput(input);
  const action = input.direction === "ingress" ? "AuthorizeSecurityGroupIngress" : "AuthorizeSecurityGroupEgress";
  await ec2Query(region, ec2, action, buildAuthorizeRuleParams(groupId, input));
}

export async function modifySecurityGroupRule(ec2, region, groupId, input) {
  validateRuleInput(input, { requireRuleId: true });
  await ec2Query(region, ec2, "ModifySecurityGroupRules", buildModifyRuleParams(groupId, input));
}

export async function revokeSecurityGroupRule(ec2, region, groupId, direction, ruleId) {
  const action = direction === "ingress" ? "RevokeSecurityGroupIngress" : "RevokeSecurityGroupEgress";
  await ec2Query(region, ec2, action, { GroupId: groupId, "SecurityGroupRuleId.1": ruleId });
}

export const isSecurityGroupRuleId = (value) => typeof value === "string" && RULE_ID_PATTERN.test(value);
