import assert from "node:assert/strict";
import test from "node:test";

import {
  buildModifyNetworkInterfaceGroupsParams,
  parseNetworkInterfacesXml,
  replaceNetworkInterfaceGroups,
  validateNetworkInterfaceGroupIds,
  NetworkInterfaceInputError,
} from "../src/server/utils/aws-network-interfaces.js";

const aws = { AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test" };

test("network interface parser extracts attachment and current security groups", () => {
  const interfaces = parseNetworkInterfacesXml(`<DescribeNetworkInterfacesResponse><networkInterfaceSet><item><networkInterfaceId>eni-a1</networkInterfaceId><vpcId>vpc-123</vpcId><subnetId>subnet-123</subnetId><description>Web &amp; app</description><status>in-use</status><requesterManaged>false</requesterManaged><interfaceType>interface</interfaceType><groupSet><item><groupId>sg-a1</groupId><groupName>web</groupName></item></groupSet><attachment><instanceId>i-a1</instanceId><deviceIndex>0</deviceIndex></attachment></item></networkInterfaceSet></DescribeNetworkInterfacesResponse>`);
  assert.deepEqual(interfaces, [{
    networkInterfaceId: "eni-a1", vpcId: "vpc-123", subnetId: "subnet-123", instanceId: "i-a1",
    description: "Web & app", status: "in-use", requesterManaged: false, interfaceType: "interface",
    deviceIndex: 0, groups: [{ id: "sg-a1", name: "web" }],
  }]);
});

test("security group replacement encodes the complete requested group set", () => {
  assert.deepEqual(buildModifyNetworkInterfaceGroupsParams("eni-a1", ["sg-a1", "sg-b2"]), {
    NetworkInterfaceId: "eni-a1", "SecurityGroupId.1": "sg-a1", "SecurityGroupId.2": "sg-b2",
  });
});

test("group replacement rejects empty lists before any AWS request", () => {
  assert.throws(() => validateNetworkInterfaceGroupIds([]), NetworkInterfaceInputError);
});

test("group replacement rejects a group from another VPC before mutation", async () => {
  const originalFetch = globalThis.fetch;
  const actions = [];
  globalThis.fetch = async (_url, init) => {
    const params = new URLSearchParams(init.body);
    actions.push(params.get("Action"));
    if (params.get("Action") === "DescribeNetworkInterfaces") {
      return new Response(`<DescribeNetworkInterfacesResponse><networkInterfaceSet><item><networkInterfaceId>eni-a1</networkInterfaceId><vpcId>vpc-123</vpcId><requesterManaged>false</requesterManaged></item></networkInterfaceSet></DescribeNetworkInterfacesResponse>`);
    }
    return new Response(`<DescribeSecurityGroupsResponse><securityGroupInfo><item><groupId>sg-b2</groupId><vpcId>vpc-other</vpcId></item></securityGroupInfo></DescribeSecurityGroupsResponse>`);
  };
  try {
    await assert.rejects(replaceNetworkInterfaceGroups(aws, "us-east-1", "eni-a1", ["sg-b2"]), NetworkInterfaceInputError);
    assert.deepEqual(actions, ["DescribeNetworkInterfaces", "DescribeSecurityGroups"]);
  } finally { globalThis.fetch = originalFetch; }
});

test("group replacement rejects AWS-managed interface types before mutation", async () => {
  const originalFetch = globalThis.fetch;
  const actions = [];
  globalThis.fetch = async (_url, init) => {
    const params = new URLSearchParams(init.body);
    actions.push(params.get("Action"));
    return new Response(`<DescribeNetworkInterfacesResponse><networkInterfaceSet><item><networkInterfaceId>eni-a1</networkInterfaceId><vpcId>vpc-123</vpcId><requesterManaged>false</requesterManaged><interfaceType>nat_gateway</interfaceType></item></networkInterfaceSet></DescribeNetworkInterfacesResponse>`);
  };
  try {
    await assert.rejects(replaceNetworkInterfaceGroups(aws, "us-east-1", "eni-a1", ["sg-b2"]), NetworkInterfaceInputError);
    assert.deepEqual(actions, ["DescribeNetworkInterfaces"]);
  } finally { globalThis.fetch = originalFetch; }
});
