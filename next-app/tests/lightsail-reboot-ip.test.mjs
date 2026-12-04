import assert from "node:assert/strict";
import test from "node:test";

import { rotateLightsailPublicIp } from "../src/server/utils/lightsail-power.js";

const FAKE_AWS_ENV = {
  AWS_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
  AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
};

const MACHINE = { region: "us-east-1", instanceId: "web" };

/** 依 X-Amz-Target 分派 Lightsail JSON API 的假回應，並記錄呼叫順序。 */
function installLightsailMock(handler) {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init = {}) => {
    const target = String(init.headers?.["X-Amz-Target"] || "");
    const operation = target.split(".").pop() || "";
    const body = JSON.parse(String(init.body || "{}"));
    calls.push({ operation, body });
    const result = await handler(operation, body, calls);
    return new Response(JSON.stringify(result.body ?? {}), { status: result.status ?? 200 });
  };
  return {
    calls,
    restore() {
      globalThis.fetch = originalFetch;
    },
  };
}

function jsonBody(instance, extra = {}) {
  return { body: { instance, ...extra } };
}

test("Lightsail 動態 IP：沒有 attached Static IP 時走 stop→start 並取得新 IP", async () => {
  let instanceCalls = 0;
  const mock = installLightsailMock(operation => {
    if (operation === "GetStaticIps") {
      return { body: { staticIps: [] } };
    }
    if (operation === "GetInstance") {
      instanceCalls += 1;
      if (instanceCalls === 1) {
        return jsonBody({ state: { name: "running" }, publicIpAddress: "1.2.3.4" });
      }
      if (instanceCalls === 2) {
        return jsonBody({ state: { name: "stopped" } });
      }
      return jsonBody({ state: { name: "running" }, publicIpAddress: "5.6.7.8" });
    }
    return {};
  });

  try {
    const result = await rotateLightsailPublicIp(FAKE_AWS_ENV, MACHINE, { pollIntervalMs: 0 });
    assert.equal(result.previousIp, "1.2.3.4");
    assert.equal(result.newIp, "5.6.7.8");
    assert.equal(result.method, "stop-start");
    assert.equal(result.ipv6Rotated, false);
    assert.deepEqual(
      mock.calls.map(call => call.operation),
      [
        "GetStaticIps",
        "GetInstance",
        "StopInstance",
        "GetInstance",
        "StartInstance",
        "GetInstance",
        "GetInstance",
      ],
    );
  } finally {
    mock.restore();
  }
});

test("Lightsail Static IP：依 attachedTo 找到自訂名稱並重配新 IP", async () => {
  const mock = installLightsailMock(operation => {
    if (operation === "GetStaticIps") {
      return {
        body: {
          staticIps: [
            { name: "other-ip", ipAddress: "9.9.9.9", attachedTo: "other" },
            { name: "custom-static-ip", ipAddress: "1.2.3.4", attachedTo: "web" },
          ],
        },
      };
    }
    if (operation === "GetStaticIp") {
      return {
        body: {
          staticIp: { name: "custom-static-ip", ipAddress: "5.6.7.8", attachedTo: "web" },
        },
      };
    }
    return {};
  });

  try {
    const result = await rotateLightsailPublicIp(FAKE_AWS_ENV, MACHINE, { pollIntervalMs: 0 });
    assert.equal(result.previousIp, "1.2.3.4");
    assert.equal(result.newIp, "5.6.7.8");
    assert.equal(result.method, "static-reassign");
    assert.equal(result.ipv6Rotated, false);
    assert.deepEqual(
      mock.calls.map(call => call.operation),
      [
        "GetStaticIps",
        "DetachStaticIp",
        "ReleaseStaticIp",
        "AllocateStaticIp",
        "AttachStaticIp",
        "GetStaticIp",
      ],
    );
    assert.equal(mock.calls.find(call => call.operation === "DetachStaticIp")?.body.staticIpName, "custom-static-ip");
  } finally {
    mock.restore();
  }
});

test("Lightsail Static IP：GetStaticIps 分頁時仍能找到 attached 的位址", async () => {
  let listCalls = 0;
  const mock = installLightsailMock((operation, body) => {
    if (operation === "GetStaticIps") {
      listCalls += 1;
      if (listCalls === 1) {
        assert.equal(body.pageToken, undefined);
        return {
          body: {
            staticIps: [{ name: "other-ip", ipAddress: "9.9.9.9", attachedTo: "other" }],
            nextPageToken: "p2",
          },
        };
      }
      assert.equal(body.pageToken, "p2");
      return {
        body: {
          staticIps: [{ name: "web-ip", ipAddress: "1.2.3.4", attachedTo: "web" }],
        },
      };
    }
    if (operation === "GetStaticIp") {
      return {
        body: { staticIp: { name: "web-ip", ipAddress: "5.6.7.8", attachedTo: "web" } },
      };
    }
    return {};
  });

  try {
    const result = await rotateLightsailPublicIp(FAKE_AWS_ENV, MACHINE, { pollIntervalMs: 0 });
    assert.equal(result.method, "static-reassign");
    assert.equal(result.newIp, "5.6.7.8");
    assert.equal(mock.calls.filter(call => call.operation === "GetStaticIps").length, 2);
    assert.equal(mock.calls.find(call => call.operation === "AllocateStaticIp")?.body.staticIpName, "web-ip");
  } finally {
    mock.restore();
  }
});

test("Lightsail 同時更換 IPv6：以 SetIpAddressType ipv4→dualstack 切換", async () => {
  let instanceCalls = 0;
  const mock = installLightsailMock(operation => {
    if (operation === "GetStaticIps") {
      return { body: { staticIps: [] } };
    }
    if (operation === "GetInstance") {
      instanceCalls += 1;
      if (instanceCalls === 1) {
        return jsonBody({ state: { name: "running" }, publicIpAddress: "1.2.3.4" });
      }
      if (instanceCalls === 2) {
        return jsonBody({ state: { name: "stopped" } });
      }
      return jsonBody({ state: { name: "running" }, publicIpAddress: "5.6.7.8" });
    }
    return {};
  });

  try {
    const result = await rotateLightsailPublicIp(FAKE_AWS_ENV, MACHINE, {
      includeIpv6: true,
      pollIntervalMs: 0,
    });
    assert.equal(result.ipv6Rotated, true);
    assert.equal(result.newIp, "5.6.7.8");
    const ipTypes = mock.calls
      .filter(call => call.operation === "SetIpAddressType")
      .map(call => call.body.ipAddressType);
    assert.deepEqual(ipTypes, ["ipv4", "dualstack"]);
    assert.equal(
      mock.calls.some(call => call.operation === "SetIpAddressType" && call.body.resourceName === "web"),
      true,
    );
  } finally {
    mock.restore();
  }
});
