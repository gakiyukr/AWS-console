// OCI IAM 與租戶管理呼叫。
// - 經典 Identity API（service "identity"，/20160918）：租戶、使用者、群組、
//   API Key、控制台密碼與 compartment 清單。
// - Identity Domains（SCIM，/admin/v1）：域級設定如密碼策略與通知收件人。
//   SCIM 請求以 ListDomains 回的 default domain url 作絕對路徑，簽章機制不變
//   （ociSignedFetch 的 new URL(path, base) 對絕對 URL 會直接採用）。
import { ociRequestJson } from "./oci-request.js";
import { OciApiError } from "./oci-error.js";

function request(ctx, service = "identity") {
  return (options) => ociRequestJson({
    ...options,
    service,
    account: ctx.account,
    privateKeyPem: ctx.privateKeyPem,
  });
}

/** 分頁聚合（opc-next-page），上限 20 頁避免失控。 */
async function listAll(fetchPage) {
  const items = [];
  let page = null;
  for (let i = 0; i < 20; i += 1) {
    const response = await fetchPage(page);
    const data = await response.json();
    if (Array.isArray(data)) {
      items.push(...data);
    }
    page = response.headers.get("opc-next-page");
    if (!page) break;
  }
  return items;
}

/** 租戶資訊（GetTenancy）。 */
export async function getTenancy(ctx) {
  return request(ctx)({
    method: "GET",
    path: `/20160918/tenancies/${encodeURIComponent(ctx.account.tenancyOcid)}`,
  });
}

/**
 * 列出 tenancy 內 IAM 使用者（含 MFA 與最後登入時間）。
 * @returns {Promise<Array<{ id: string, name: string, email: string, description: string,
 *   state: string, isMfaActivated: boolean, timeCreated: string | null, lastLogin: string | null }>>}
 */
export async function listIamUsers(ctx) {
  const api = request(ctx);
  const rows = await listAll(page => api({
    method: "GET",
    path: "/20160918/users",
    query: { compartmentId: ctx.account.tenancyOcid, ...(page ? { page } : {}) },
  }));
  return rows
    .filter(row => row?.id)
    .map(row => ({
      id: String(row.id),
      name: String(row.name || ""),
      email: String(row.email || ""),
      description: String(row.description || ""),
      state: String(row.lifecycleState || ""),
      isMfaActivated: row.isMfaActivated === true,
      timeCreated: row.timeCreated ? String(row.timeCreated) : null,
      lastLogin: row.lastSuccessfulLoginTime ? String(row.lastSuccessfulLoginTime) : null,
    }));
}

/** 建立 IAM 使用者；admin 為 true 時加入 Administrators 群組。 */
export async function createIamUser(ctx, { name, email, description, admin = true }) {
  const api = request(ctx);
  const user = await api({
    method: "POST",
    path: "/20160918/users",
    body: {
      compartmentId: ctx.account.tenancyOcid,
      name,
      description: description || name,
      email,
    },
  });
  let adminGroupId = "";
  if (admin && user?.id) {
    try {
      const groups = await api({
        method: "GET",
        path: "/20160918/groups",
        query: { compartmentId: ctx.account.tenancyOcid, name: "Administrators" },
      });
      const group = (Array.isArray(groups) ? groups : []).find(row => row?.name === "Administrators" && row?.id);
      if (group) {
        await api({
          method: "POST",
          path: "/20160918/userGroupMemberships",
          body: { userId: user.id, groupId: group.id },
        });
        adminGroupId = String(group.id);
      }
    } catch {
      // 加入群組失敗不影響使用者建立；由前端提示管理員手動指派
    }
  }
  return {
    id: String(user?.id || ""),
    name: String(user?.name || name),
    email: String(user?.email || email),
    description: String(user?.description || ""),
    state: String(user?.lifecycleState || ""),
    adminGroupId,
  };
}

/** 刪除 IAM 使用者（連帶其 API Key 等憑證由 OCI 處理）。 */
export async function deleteIamUser(ctx, userId) {
  return request(ctx)({
    method: "DELETE",
    path: `/20160918/users/${encodeURIComponent(userId)}`,
  });
}

/** 更新使用者 email／描述（未提供的欄位保持原值）。 */
export async function updateIamUser(ctx, userId, { email, description }) {
  const body = {};
  if (email !== undefined) body.email = email;
  if (description !== undefined) body.description = description;
  if (Object.keys(body).length === 0) {
    throw new OciApiError("沒有要更新的欄位", 400);
  }
  return request(ctx)({
    method: "PUT",
    path: `/20160918/users/${encodeURIComponent(userId)}`,
    body,
  });
}

/**
 * 產生（或重置）使用者的 OCI 控制台登入密碼。
 * 回傳的密碼由 OCI 一次性產生，之後無法再查詢。
 */
export async function resetIamUserPassword(ctx, userId) {
  const payload = await request(ctx)({
    method: "POST",
    path: `/20160918/users/${encodeURIComponent(userId)}/uiPassword`,
    body: {},
  });
  const password = String(payload?.uIPassword?.password || "");
  if (!password) {
    throw new OciApiError("OCI 未回傳新的控制台密碼", 502);
  }
  return { password };
}

/** 列出使用者的 API Key（fingerprint 清單）。 */
export async function listUserApiKeys(ctx, userId) {
  const rows = await request(ctx)({
    method: "GET",
    path: `/20160918/users/${encodeURIComponent(userId)}/apiKeys`,
  });
  return (Array.isArray(rows) ? rows : [])
    .filter(row => row?.fingerprint)
    .map(row => ({ fingerprint: String(row.fingerprint), timeCreated: row.timeCreated || null }));
}

/** 清除使用者全部 API Key；回傳刪除數量。 */
export async function clearUserApiKeys(ctx, userId) {
  const keys = await listUserApiKeys(ctx, userId);
  const api = request(ctx);
  let count = 0;
  for (const key of keys) {
    await api({
      method: "DELETE",
      path: `/20160918/users/${encodeURIComponent(userId)}/apiKeys/${encodeURIComponent(key.fingerprint)}`,
    });
    count += 1;
  }
  return { count };
}

/**
 * 取得 tenancy 的 Identity Domain SCIM 端點（default domain）。
 * 需要 IAM 讀取權限（read domains）。
 */
export async function getDefaultDomainUrl(ctx) {
  const domains = await request(ctx)({
    method: "GET",
    path: "/20160918/domains",
    query: { compartmentId: ctx.account.tenancyOcid },
  });
  const rows = Array.isArray(domains) ? domains : [];
  const domain = rows.find(row => row?.isDefault) || rows[0];
  const url = String(domain?.url || "").replace(/\/+$/, "");
  if (!url) {
    throw new OciApiError("找不到 tenancy 的 Identity Domain 端點（需要域管理權限）", 409);
  }
  return url;
}

/** 列出網域的密碼策略（SCIM）。 */
export async function listPasswordPolicies(ctx, domainUrl) {
  const payload = await ociRequestJson({
    account: ctx.account,
    privateKeyPem: ctx.privateKeyPem,
    service: "iaas",
    method: "GET",
    path: `${domainUrl}/admin/v1/PasswordPolicies`,
    query: { limit: "100" },
  });
  return (Array.isArray(payload?.resources) ? payload.resources : []);
}

/**
 * 設定密碼過期天數（0 = 永不過期）。
 * 只修改「Custom」強度的策略；其他強度由 OCI 管理，不可改。
 */
export async function setPasswordExpiry(ctx, domainUrl, days) {
  const value = Math.max(0, Math.min(Math.trunc(Number(days)), 99999));
  const policies = (await listPasswordPolicies(ctx, domainUrl))
    .filter(row => row?.passwordStrength === "Custom" && row?.id);
  if (policies.length === 0) {
    throw new OciApiError("沒有可修改的密碼策略（需要 Custom 強度）", 409);
  }
  for (const policy of policies) {
    await ociRequestJson({
      account: ctx.account,
      privateKeyPem: ctx.privateKeyPem,
      service: "iaas",
      method: "PUT",
      path: `${domainUrl}/admin/v1/PasswordPolicies/${encodeURIComponent(policy.id)}`,
      body: {
        ...policy,
        schemas: Array.isArray(policy.schemas) && policy.schemas.length
          ? policy.schemas
          : ["urn:ietf:params:scim:schemas:oracle:idcs:PasswordPolicy"],
        passwordExpiresAfter: value,
        forcePasswordReset: false,
        passwordExpireWarning: 7,
      },
    });
  }
  return { days: value };
}

/** 讀取網域通知收件人（SCIM NotificationSettings）。 */
export async function getNotificationRecipients(ctx, domainUrl) {
  const payload = await ociRequestJson({
    account: ctx.account,
    privateKeyPem: ctx.privateKeyPem,
    service: "iaas",
    method: "GET",
    path: `${domainUrl}/admin/v1/NotificationSettings`,
    query: { limit: "100" },
  });
  const setting = (Array.isArray(payload?.resources) ? payload.resources : [])[0];
  return (Array.isArray(setting?.testRecipients)
    ? setting.testRecipients.map(String).filter(Boolean)
    : []);
}

/** 寫入網域通知收件人。 */
export async function setNotificationRecipients(ctx, domainUrl, recipients) {
  const payload = await ociRequestJson({
    account: ctx.account,
    privateKeyPem: ctx.privateKeyPem,
    service: "iaas",
    method: "GET",
    path: `${domainUrl}/admin/v1/NotificationSettings`,
    query: { limit: "100" },
  });
  const setting = (Array.isArray(payload?.resources) ? payload.resources : [])[0];
  if (!setting?.id) {
    throw new OciApiError("沒有可修改的通知設定（需要域管理權限）", 409);
  }
  await ociRequestJson({
    account: ctx.account,
    privateKeyPem: ctx.privateKeyPem,
    service: "iaas",
    method: "PUT",
    path: `${domainUrl}/admin/v1/NotificationSettings/${encodeURIComponent(setting.id)}`,
    body: {
      ...setting,
      schemas: Array.isArray(setting.schemas) && setting.schemas.length
        ? setting.schemas
        : ["urn:ietf:params:scim:schemas:oracle:idcs:NotificationSettings"],
      testRecipients: recipients,
      testModeEnabled: true,
    },
  });
  return { recipients };
}

/** 列出可存取的 compartment（供建機選擇目標區間）。 */
export async function listCompartments(ctx) {
  const api = request(ctx);
  const rows = await listAll(page => api({
    method: "GET",
    path: "/20160918/compartments",
    query: {
      compartmentId: ctx.account.tenancyOcid,
      accessLevel: "ACCESSIBLE",
      compartmentIdInSubtree: "true",
      ...(page ? { page } : {}),
    },
  }));
  return rows
    .filter(row => row?.id && String(row.lifecycleState) === "ACTIVE")
    .map(row => ({
      id: String(row.id),
      name: String(row.name || row.id),
      isRoot: String(row.id) === String(ctx.account.tenancyOcid),
      parentId: row.compartmentId ? String(row.compartmentId) : "",
    }));
}
