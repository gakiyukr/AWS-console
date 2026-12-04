import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";

import { assertSafeEndpointUrl, isEmailVerifiedClaimAcceptable } from "../src/server/utils/oidc.js";
import { verifyCaptchaToken } from "../src/server/utils/cap.js";
import { encryptCaptchaSecret } from "../src/server/utils/credential-crypto.js";
import { readJsonBody } from "../src/server/utils/http.js";

// ─── OIDC：email_verified ────────────────────────────────

test("email_verified 明確為 false 時拒絕，缺席或 true 時放行", () => {
  assert.equal(isEmailVerifiedClaimAcceptable({ email_verified: false }), false);
  assert.equal(isEmailVerifiedClaimAcceptable({ email_verified: true }), true);
  // IdP 未提供 claim：不鎖死，維持既有部署可用
  assert.equal(isEmailVerifiedClaimAcceptable({ email: "user@example.com" }), true);
  assert.equal(isEmailVerifiedClaimAcceptable(null), true);
  assert.equal(isEmailVerifiedClaimAcceptable(undefined), true);
});

// ─── OIDC：端點 scheme ───────────────────────────────────

test("assertSafeEndpointUrl 只接受 https 與本機 http", () => {
  assert.equal(assertSafeEndpointUrl("https://idp.example.com/auth", "授權端點").protocol, "https:");
  assert.equal(assertSafeEndpointUrl("https://idp.example.com:8443/token", "Token 端點").protocol, "https:");

  // 本機測試 IdP 允許 http
  for (const url of [
    "http://localhost:3000/authorize",
    "http://127.0.0.1:3000/authorize",
    "http://[::1]:3000/authorize",
  ]) {
    assert.equal(assertSafeEndpointUrl(url, "授權端點").protocol, "http:");
  }
});

test("assertSafeEndpointUrl 拒絕 javascript:/data:/非本機 http", () => {
  for (const url of [
    "javascript:alert(document.cookie)",
    "data:text/html,<script>alert(1)</script>",
    "http://idp.example.com/authorize",
    "ftp://idp.example.com/authorize",
    "//idp.example.com/authorize",
    "",
  ]) {
    assert.throws(
      () => assertSafeEndpointUrl(url, "授權端點"),
      /必須使用 https:\/\//,
      `應拒絕 ${JSON.stringify(url)}`,
    );
  }
});

// ─── Cap：停用渠道 ──────────────────────────────────────

const encryptionKey = randomBytes(32).toString("base64");
const encryptedSecret = await encryptCaptchaSecret("captcha-secret-value", encryptionKey);

function captchaDb(row) {
  return {
    prepare: () => ({
      bind: () => ({
        first: async () => row,
      }),
    }),
  };
}

function disabledRow() {
  return {
    provider: "cap",
    enabled: 0,
    endpoint: "https://cap.example.com",
    siteKey: "public-site-key",
    secretCiphertext: encryptedSecret.clientSecretCiphertext,
    secretIv: encryptedSecret.clientSecretIv,
    secretHint: "alue",
  };
}

test("已配置但停用的渠道一律拒絕，且不發出外部請求", async () => {
  // 若流程走到 fetch 會連外；停用判斷必須在此之前返回
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("停用渠道不應呼叫外部驗證服務");
  };
  try {
    for (const provider of ["cap", "turnstile", "hcaptcha"]) {
      const result = await verifyCaptchaToken(
        { DB: captchaDb(disabledRow()), CREDENTIAL_ENCRYPTION_KEY: encryptionKey },
        provider,
        "visitor-token",
      );
      assert.equal(result.success, false, `${provider} 應驗證失敗`);
      assert.match(result.error, /已停用/, `${provider} 應回報渠道停用`);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ─── HTTP：readJsonBody 大小上限 ────────────────────────

function textRequest(text) {
  return { text: async () => text };
}

test("readJsonBody 超過 maxBytes 回 null", async () => {
  assert.equal(await readJsonBody(textRequest('{"machineId":1}'), { maxBytes: 5 }), null);
  // 多位元字元以 UTF-8 位元組計：8 bytes > 5
  assert.equal(await readJsonBody(textRequest('"測試"'), { maxBytes: 5 }), null);
});

test("readJsonBody 正常 JSON 回物件，解析失敗回 null", async () => {
  assert.deepEqual(await readJsonBody(textRequest('{"machineId":7}'), { maxBytes: 10240 }), {
    machineId: 7,
  });
  assert.equal(await readJsonBody(textRequest("not-json"), { maxBytes: 10240 }), null);
});

test("readJsonBody 未給 maxBytes 時維持原行為", async () => {
  const data = await readJsonBody({ json: async () => ({ ok: true }) });
  assert.deepEqual(data, { ok: true });
});
