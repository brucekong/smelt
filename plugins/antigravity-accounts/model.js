// Antigravity 多账户插件的纯领域模型（不依赖 NSH / 宿主运行时，由 bun test 直接验证）。

import { DEFAULT_RUNNING_SESSION_POLICY, RUNNING_SESSION_POLICIES } from "./contract.js";

export const AGY_KEYCHAIN_SERVICE = "gemini";
export const AGY_KEYCHAIN_ACCOUNT = "antigravity";
export const VAULT_KEYCHAIN_SERVICE = "smelt.antigravity-accounts";

const GO_KEYRING_BASE64_PREFIX = "go-keyring-base64:";
const GO_KEYRING_ENCODED_PREFIX = "go-keyring-encoded:";
const MAX_CREDENTIAL_BYTES = 64 * 1024;
const MAX_SECURITY_LINE_BYTES = 4096;
const MAX_DISPLAY_NAME_LEN = 64;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export function utf8ByteLength(text) {
  return utf8Encoder.encode(String(text ?? "")).length;
}

export function encodeBase64Utf8(text) {
  const bytes = utf8Encoder.encode(text);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function decodeBase64Utf8(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return utf8Decoder.decode(bytes);
}

function decodeHexUtf8(hex) {
  if (!hex || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) {
    throw new Error("invalid hex credential");
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return utf8Decoder.decode(bytes);
}

export function decodeKeychainValue(raw) {
  if (typeof raw !== "string") {
    throw new Error("Antigravity credentials must be a string.");
  }
  const trimmed = raw.trim();
  if (!trimmed || utf8ByteLength(trimmed) > MAX_CREDENTIAL_BYTES) {
    throw new Error("Antigravity credentials could not be decoded.");
  }
  if (trimmed.startsWith(GO_KEYRING_BASE64_PREFIX)) {
    const encoded = trimmed.slice(GO_KEYRING_BASE64_PREFIX.length).trim();
    if (!encoded) {
      throw new Error("Antigravity credentials could not be decoded.");
    }
    return decodeBase64Utf8(encoded);
  }
  if (trimmed.startsWith(GO_KEYRING_ENCODED_PREFIX)) {
    const encoded = trimmed.slice(GO_KEYRING_ENCODED_PREFIX.length).trim();
    return decodeHexUtf8(encoded);
  }
  return trimmed;
}

export function encodeKeychainValue(contents) {
  if (typeof contents !== "string" || !contents.trim() || utf8ByteLength(contents) > MAX_CREDENTIAL_BYTES) {
    throw new Error("Antigravity credentials could not be encoded.");
  }
  return `${GO_KEYRING_BASE64_PREFIX}${encodeBase64Utf8(contents)}`;
}

function decodeJwtPayload(jwt) {
  if (typeof jwt !== "string") return null;
  const parts = jwt.split(".");
  if (parts.length !== 3 || !/^[A-Za-z0-9_-]+$/.test(parts[1])) return null;
  try {
    let b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4 !== 0) b64 += "=";
    const jsonText = decodeBase64Utf8(b64);
    const parsed = JSON.parse(jsonText);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function normalizeEmail(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > 320 || !trimmed.includes("@") || /\s/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function readIdentityFromIdToken(idToken) {
  const claims = decodeJwtPayload(idToken);
  if (!claims) return null;
  const iss = typeof claims.iss === "string" ? claims.iss : "";
  if (iss !== "accounts.google.com" && iss !== "https://accounts.google.com") {
    return null;
  }
  const subject = typeof claims.sub === "string" && claims.sub.trim() ? claims.sub.trim() : null;
  const email =
    claims.email_verified === false ? null : normalizeEmail(claims.email);
  return { subject, email };
}

/**
 * 解析 `agy` 写在钥匙串里的原始凭据字符串（带或不带 `go-keyring-base64:` 前缀）。
 */
export function parseCredentialPayload(raw) {
  const contents = decodeKeychainValue(raw);
  let value;
  try {
    value = JSON.parse(contents);
  } catch {
    throw new Error("Antigravity credentials are not valid JSON.");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Antigravity credentials are not a JSON object.");
  }
  const authMethod = typeof value.auth_method === "string" ? value.auth_method.trim() : "";
  const isApiKey = authMethod.toLowerCase().includes("api-key");
  const tokenObj = value.token && typeof value.token === "object" && !Array.isArray(value.token) ? value.token : null;

  const accessTokenRaw =
    (tokenObj && typeof tokenObj.access_token === "string" ? tokenObj.access_token : null) ??
    (typeof value.access_token === "string" ? value.access_token : null) ??
    "";
  const accessToken = accessTokenRaw.trim();
  if (!isApiKey && !accessToken) {
    throw new Error("Antigravity credentials are missing an access token.");
  }

  const refreshTokenRaw =
    (tokenObj && typeof tokenObj.refresh_token === "string" ? tokenObj.refresh_token : null) ??
    (typeof value.refresh_token === "string" ? value.refresh_token : null);
  const refreshToken = refreshTokenRaw && refreshTokenRaw.trim() ? refreshTokenRaw.trim() : null;

  const idToken = (tokenObj && tokenObj.id_token) ?? value.id_token ?? null;
  const jwtIdentity = readIdentityFromIdToken(idToken);
  const email =
    jwtIdentity?.email ??
    normalizeEmail(value.id_token_email) ??
    normalizeEmail(value.email) ??
    null;

  const expiryRaw = (tokenObj && tokenObj.expiry) ?? value.expiry;
  const expiryMs = typeof expiryRaw === "string" ? Date.parse(expiryRaw) : Number.NaN;
  const expiresAtMs = Number.isFinite(expiryMs) && expiryMs > 0 ? expiryMs : null;

  return {
    contents,
    authMethod,
    isApiKey,
    email,
    subject: jwtIdentity?.subject ?? null,
    accessToken,
    hasRefreshToken: Boolean(refreshToken),
    expiresAtMs,
  };
}

/** 轻量稳定的双路 32-bit FNV-1a 指纹（纯 JS，QuickJS/Bun 通用），用来比较钥匙串属性文本是否变化。 */
export function fingerprintText(text) {
  const bytes = utf8Encoder.encode(String(text ?? ""));
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    h1 ^= b;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= b ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}-${bytes.length}`;
}

/**
 * 解析 `security find-generic-password -s gemini -a antigravity`（不带 `-w`，无系统弹窗）的属性输出。
 */
export function parseKeychainAttributes(stdout) {
  if (typeof stdout !== "string" || !stdout.trim()) return null;
  const cdatMatch = /"cdat"<timedate>=[^"]*"([^"\\]+)/.exec(stdout);
  const mdatMatch = /"mdat"<timedate>=[^"]*"([^"\\]+)/.exec(stdout);
  const keychainMatch = /^keychain:\s*"([^"]+)"/m.exec(stdout);
  return {
    fingerprint: fingerprintText(stdout),
    createdAt: cdatMatch ? cdatMatch[1] : null,
    modifiedAt: mdatMatch ? mdatMatch[1] : null,
    keychainPath: keychainMatch ? keychainMatch[1] : null,
  };
}

/**
 * 构造 `security -i` 的标准输入命令，避免把凭据暴露在进程命令行参数（`ps`）中。
 */
export function buildSecuritySetCommand(service, account, encodedSecret) {
  for (const val of [service, account, encodedSecret]) {
    if (typeof val !== "string" || !val || /[\r\n"\\]/.test(val)) {
      throw new Error("Invalid keychain command parameter.");
    }
  }
  const line = `add-generic-password -U -s "${service}" -a "${account}" -w ${encodedSecret}\n`;
  if (utf8ByteLength(line) > MAX_SECURITY_LINE_BYTES) {
    throw new Error("Antigravity credentials exceed the macOS security interactive line limit.");
  }
  return line;
}

export function accountIdForEmail(email) {
  const normalized = normalizeEmail(email);
  if (!normalized) {
    throw new Error("Invalid email for Antigravity account.");
  }
  return `google:${normalized}`;
}

export function sanitizeDisplayName(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/\s+/g, " ");
  if (!trimmed) return null;
  return trimmed.slice(0, MAX_DISPLAY_NAME_LEN);
}

export function normalizePolicy(raw) {
  if (typeof raw === "string" && RUNNING_SESSION_POLICIES.includes(raw)) {
    return raw;
  }
  return DEFAULT_RUNNING_SESSION_POLICY;
}

export function machineKey(machine) {
  return typeof machine === "string" && machine.length > 0 ? machine : "";
}

export function filterAccounts(accounts, query) {
  const list = Array.isArray(accounts) ? accounts : [];
  const needle = typeof query === "string" ? query.trim().toLowerCase() : "";
  if (!needle) return list;
  return list.filter((acc) => {
    const email = String(acc?.email ?? "").toLowerCase();
    const name = String(acc?.display_name ?? "").toLowerCase();
    return email.includes(needle) || name.includes(needle);
  });
}

export function accountPrimaryLabel(account) {
  if (!account) return "";
  const name = sanitizeDisplayName(account.display_name);
  return name ?? String(account.email ?? "");
}

export function shortAccountLabel(account) {
  if (!account) return "";
  const name = sanitizeDisplayName(account.display_name);
  if (name) return name;
  const email = String(account.email ?? "");
  const at = email.indexOf("@");
  return at > 0 ? email.slice(0, at) : email;
}

/**
 * 找出某台机器上所有正在运行的 Antigravity ACP 会话，分为空闲（可安全重启）和忙碌（保持运行）。
 */
export function classifyAntigravitySessions(directory, states, statusOf) {
  const idleIds = [];
  const busyIds = [];
  const convs = Array.isArray(directory?.conversations) ? directory.conversations : [];
  const stateById = new Map();
  for (const st of Array.isArray(states) ? states : []) {
    if (st && typeof st.id === "string") {
      stateById.set(st.id, st);
    }
  }
  const seen = new Set();
  for (const conv of convs) {
    const acp = conv?.acp;
    if (!acp || acp.agent !== "antigravity" || typeof acp.sid !== "string" || !acp.sid) {
      continue;
    }
    if (seen.has(acp.sid)) continue;
    seen.add(acp.sid);
    const st = stateById.get(acp.sid);
    if (!st) {
      // 未拉起/已休眠的会话下次唤醒时会自动读新凭据，不需要重启。
      continue;
    }
    const status = statusOf(st);
    if (status === "running" || status === "needs_you") {
      busyIds.push(acp.sid);
    } else if (status === "idle") {
      idleIds.push(acp.sid);
    }
  }
  return { idleIds, busyIds };
}

const AGY_LOGIN_REDIRECT = "https://antigravity.google/oauth-callback";
const AGY_AUTH_PATHS = new Set(["/o/oauth2/auth", "/o/oauth2/v2/auth"]);
const MAX_LOGIN_INPUT_CHARS = 16384;

/** 从 `agy acp --login` 的一行输出中提取并校验 Google OAuth 登录链接。 */
export function extractAgyLoginUrl(line) {
  if (typeof line !== "string") return null;
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > MAX_LOGIN_INPUT_CHARS || /\s/.test(trimmed)) {
    return null;
  }
  try {
    const url = new URL(trimmed);
    const one = (name) => {
      const vals = url.searchParams.getAll(name);
      return vals.length === 1 ? (vals[0] ?? "") : "";
    };
    const valid =
      url.origin === "https://accounts.google.com" &&
      AGY_AUTH_PATHS.has(url.pathname) &&
      !url.username &&
      !url.password &&
      !url.hash &&
      one("response_type") === "code" &&
      one("redirect_uri") === AGY_LOGIN_REDIRECT &&
      /^\S{1,512}$/.test(one("state"));
    return valid ? trimmed : null;
  } catch {
    return null;
  }
}

/** 校验并规范化用户粘贴的 Google 授权码或回调 URL（仅允许单行）。 */
export function sanitizeAgyLoginAnswer(pasted) {
  if (typeof pasted !== "string") return null;
  const answer = pasted.trim();
  if (!answer || answer.length > MAX_LOGIN_INPUT_CHARS) return null;
  for (const ch of answer) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 0x20 || cp === 0x7f) return null;
  }
  if (/^https?:\/\//i.test(answer)) {
    try {
      const url = new URL(answer);
      return `${url.origin}${url.pathname}` === AGY_LOGIN_REDIRECT && url.searchParams.get("code")
        ? answer
        : null;
    } catch {
      return null;
    }
  }
  return /\s/.test(answer) ? null : answer;
}

/** 增量拆分进程输出流为完整行与未完尾行。 */
export function splitLinesChunk(buffer, chunk) {
  const combined = String(buffer ?? "") + String(chunk ?? "");
  const parts = combined.split(/\r?\n/);
  const rest = parts.pop() ?? "";
  return { lines: parts, rest };
}

/**
 * 根据已保存列表、已知当前选中 id 和钥匙串无弹窗探测结果，计算对外展示的状态快照。
 */
export function buildAccountViewState({
  accounts,
  selectedAccountId,
  policy,
  keychainPresent,
  keychainFingerprint,
  lastSyncedFingerprint,
  lastSyncedEmail,
  supported,
}) {
  const list = Array.isArray(accounts) ? accounts : [];
  let activeAccountId = null;

  if (keychainPresent) {
    if (keychainFingerprint && lastSyncedFingerprint && keychainFingerprint === lastSyncedFingerprint) {
      const byEmail = lastSyncedEmail
        ? list.find((a) => normalizeEmail(a.email) === normalizeEmail(lastSyncedEmail))
        : null;
      if (byEmail) {
        activeAccountId = byEmail.id;
      } else if (selectedAccountId && list.some((a) => a.id === selectedAccountId)) {
        activeAccountId = selectedAccountId;
      }
    } else if (!keychainFingerprint && selectedAccountId && list.some((a) => a.id === selectedAccountId)) {
      activeAccountId = selectedAccountId;
    }
  }

  const hasUnsavedLogin = Boolean(keychainPresent && !activeAccountId);

  return {
    supported: Boolean(supported),
    policy: normalizePolicy(policy),
    keychainPresent: Boolean(keychainPresent),
    activeAccountId,
    selectedAccountId: selectedAccountId && list.some((a) => a.id === selectedAccountId) ? selectedAccountId : activeAccountId,
    hasUnsavedLogin,
    accounts: list.map((acc) => ({
      ...acc,
      isCurrent: acc.id === activeAccountId,
    })),
  };
}
