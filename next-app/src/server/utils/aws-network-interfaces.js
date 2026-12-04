import { ec2Query } from "./aws-query.js";
import { childrenNamed, firstChildNamed, firstText, parseXml } from "./xml.js";

const items = (parent, name) => childrenNamed(firstChildNamed(parent, name), "item");
const text = (node, key) => firstText(node, key);

export class NetworkInterfaceInputError extends Error {
  constructor(message) { super(message); this.name = "NetworkInterfaceInputError"; this.statusCode = 400; }
}

export function parseNetworkInterfacesXml(xml) {
  const root = firstChildNamed(parseXml(xml), "DescribeNetworkInterfacesResponse");
  return items(root, "networkInterfaceSet").map((nic) => {
    const attachment = firstChildNamed(nic, "attachment");
    return {
      networkInterfaceId: text(nic, "networkInterfaceId"),
      vpcId: text(nic, "vpcId"),
      subnetId: text(nic, "subnetId"),
      instanceId: text(attachment, "instanceId"),
      description: text(nic, "description"),
      status: text(nic, "status"),
      requesterManaged: text(nic, "requesterManaged") === "true",
      interfaceType: text(nic, "interfaceType"),
      deviceIndex: text(attachment, "deviceIndex") === "" ? null : Number(text(attachment, "deviceIndex")),
      groups: items(nic, "groupSet").map((group) => ({ id: text(group, "groupId"), name: text(group, "groupName") })),
    };
  });
}

export function validateNetworkInterfaceId(value) {
  return typeof value === "string" && /^eni-[0-9a-f]{1,17}$/.test(value);
}

export function validateNetworkInterfaceGroupIds(groupIds) {
  if (!Array.isArray(groupIds) || groupIds.length === 0) throw new NetworkInterfaceInputError("至少需要選擇一個安全群組。");
  if (groupIds.some((id) => typeof id !== "string" || !/^sg-[0-9a-f]{1,17}$/.test(id))) {
    throw new NetworkInterfaceInputError("安全群組 ID 格式無效。");
  }
  if (new Set(groupIds).size !== groupIds.length) throw new NetworkInterfaceInputError("安全群組不可重複。");
}

export function buildModifyNetworkInterfaceGroupsParams(networkInterfaceId, groupIds) {
  return {
    NetworkInterfaceId: networkInterfaceId,
    ...Object.fromEntries(groupIds.map((groupId, index) => [`SecurityGroupId.${index + 1}`, groupId])),
  };
}

async function describeNetworkInterfaces(ec2, region, params) {
  const result = [];
  let nextToken;
  do {
    const xml = await ec2Query(region, ec2, "DescribeNetworkInterfaces", {
      ...params,
      ...(params["NetworkInterfaceId.1"] ? {} : { MaxResults: 1000 }),
      ...(nextToken ? { NextToken: nextToken } : {}),
    });
    result.push(...parseNetworkInterfacesXml(xml));
    nextToken = text(parseXml(xml), ["DescribeNetworkInterfacesResponse", "nextToken"]);
  } while (nextToken);
  return result;
}

export async function listNetworkInterfaces(ec2, region, vpcId) {
  return describeNetworkInterfaces(ec2, region, { "Filter.1.Name": "vpc-id", "Filter.1.Value.1": vpcId });
}

export async function replaceNetworkInterfaceGroups(ec2, region, networkInterfaceId, groupIds) {
  validateNetworkInterfaceGroupIds(groupIds);
  const [networkInterface] = await describeNetworkInterfaces(ec2, region, { "NetworkInterfaceId.1": networkInterfaceId });
  if (!networkInterface) throw new NetworkInterfaceInputError("找不到指定的網路介面。");
  if (networkInterface.requesterManaged) throw new NetworkInterfaceInputError("AWS 服務管理的網路介面不可修改安全群組。");
  // 非 "interface" 類型（如 nat_gateway、vpc_endpoint）由 AWS 服務管理，無法修改群組；空值視為一般介面。
  if (networkInterface.interfaceType && networkInterface.interfaceType !== "interface") {
    throw new NetworkInterfaceInputError("AWS 服務管理的網路介面不可修改安全群組。");
  }

  const groupParams = Object.fromEntries(groupIds.map((groupId, index) => [`GroupId.${index + 1}`, groupId]));
  const groupsXml = await ec2Query(region, ec2, "DescribeSecurityGroups", groupParams);
  const groupsRoot = firstChildNamed(parseXml(groupsXml), "DescribeSecurityGroupsResponse");
  const groups = items(groupsRoot, "securityGroupInfo");
  const foundIds = new Set(groups.map((group) => text(group, "groupId")));
  if (groupIds.some((groupId) => !foundIds.has(groupId))) throw new NetworkInterfaceInputError("指定的安全群組不存在或無法存取。");
  if (groups.some((group) => text(group, "vpcId") !== networkInterface.vpcId)) {
    throw new NetworkInterfaceInputError("所有安全群組必須屬於網路介面所在的 VPC。");
  }

  await ec2Query(region, ec2, "ModifyNetworkInterfaceAttribute", buildModifyNetworkInterfaceGroupsParams(networkInterfaceId, groupIds));
  return { networkInterfaceId, groupIds };
}
