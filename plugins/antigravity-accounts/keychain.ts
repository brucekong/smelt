// 通过 smeltd 的通用 `process.run` 访问 macOS 钥匙串和 `agy acp --login`。
// 凭据密文通过 stdin 交给 `security -i` / `curl --config -`，绝不出现在命令行参数或日志里。

import { call, localOs, machineMetaEntry } from "smelt/sdk";
import {
  AGY_KEYCHAIN_ACCOUNT,
  AGY_KEYCHAIN_SERVICE,
  VAULT_KEYCHAIN_SERVICE,
  buildSecuritySetCommand,
  encodeKeychainValue,
  normalizeEmail,
  parseCredentialPayload,
  parseKeychainAttributes,
} from "./model.js";

const SECURITY_BIN = "/usr/bin/security";
const ATTR_TIMEOUT_MS = 4_000;
const SECRET_TIMEOUT_MS = 35_000;
const LOGIN_TIMEOUT_MS = 300_000;

// macOS Security framework status 低 8 位。
const ITEM_NOT_FOUND = 44;
const ACCESS_REFUSED = new Set([36, 51, 128]);

export class AccountBridgeError extends Error {
  code: string;
  constructor(code: string, message?: string) {
    super(message ?? code);
    this.code = code;
  }
}

export interface KeychainAttrSnapshot {
  present: boolean;
  fingerprint: string | null;
  createdAt: string | null;
  modifiedAt: string | null;
}

export interface DecodedAgyCredential {
  contents: string;
  email: string;
  subject: string | null;
  authMethod: string;
  hasRefreshToken: boolean;
}

export function isMacOsHost(machine: string | null): boolean {
  if (machine == null || machine === "") {
    const os = localOs();
    return os === "darwin" || os === "macos";
  }
  const meta = machineMetaEntry(machine);
  return meta?.os === "darwin" || meta?.os === "macos";
}

async function runProcess(
  machine: string | null,
  params: {
    program: string;
    args?: string[];
    stdin?: string;
    timeout_ms?: number;
  },
): Promise<{ code: number | null; stdout: string; stderr: string; timed_out: boolean }> {
  const rpcTimeout = (params.timeout_ms ?? 30_000) + 10_000;
  return call(machine, "process.run", params, rpcTimeout);
}

/** 无弹窗读取 agy 钥匙串项的属性指纹（不带 `-w`）。 */
export async function probeAgyKeychain(machine: string | null): Promise<KeychainAttrSnapshot> {
  const res = await runProcess(machine, {
    program: SECURITY_BIN,
    args: ["find-generic-password", "-s", AGY_KEYCHAIN_SERVICE, "-a", AGY_KEYCHAIN_ACCOUNT],
    timeout_ms: ATTR_TIMEOUT_MS,
  });
  if (res.code === ITEM_NOT_FOUND) {
    return { present: false, fingerprint: null, createdAt: null, modifiedAt: null };
  }
  if (res.timed_out || res.code !== 0) {
    return { present: false, fingerprint: null, createdAt: null, modifiedAt: null };
  }
  const parsed = parseKeychainAttributes(res.stdout);
  return {
    present: parsed != null,
    fingerprint: parsed?.fingerprint ?? null,
    createdAt: parsed?.createdAt ?? null,
    modifiedAt: parsed?.modifiedAt ?? null,
  };
}

async function readGenericPasswordSecret(
  machine: string | null,
  service: string,
  account: string,
): Promise<string | null> {
  const res = await runProcess(machine, {
    program: SECURITY_BIN,
    args: ["find-generic-password", "-s", service, "-a", account, "-w"],
    timeout_ms: SECRET_TIMEOUT_MS,
  });
  if (res.code === ITEM_NOT_FOUND) {
    return null;
  }
  if (res.timed_out || (res.code != null && ACCESS_REFUSED.has(res.code))) {
    throw new AccountBridgeError("keychain_denied");
  }
  if (res.code !== 0) {
    throw new AccountBridgeError("keychain_denied");
  }
  return res.stdout.trim();
}

async function writeGenericPasswordSecret(
  machine: string | null,
  service: string,
  account: string,
  encodedSecret: string,
): Promise<void> {
  const stdin = buildSecuritySetCommand(service, account, encodedSecret);
  const res = await runProcess(machine, {
    program: SECURITY_BIN,
    args: ["-i"],
    stdin,
    timeout_ms: SECRET_TIMEOUT_MS,
  });
  if (res.timed_out || (res.code != null && ACCESS_REFUSED.has(res.code))) {
    throw new AccountBridgeError("keychain_denied");
  }
  if (res.code !== 0) {
    throw new AccountBridgeError("keychain_write_failed", res.stderr.trim() || "Keychain write failed");
  }
}

async function deleteGenericPasswordSecret(
  machine: string | null,
  service: string,
  account: string,
): Promise<void> {
  const res = await runProcess(machine, {
    program: SECURITY_BIN,
    args: ["delete-generic-password", "-s", service, "-a", account],
    timeout_ms: SECRET_TIMEOUT_MS,
  });
  if (res.code === ITEM_NOT_FOUND || res.code === 0) {
    return;
  }
  if (res.timed_out || (res.code != null && ACCESS_REFUSED.has(res.code))) {
    throw new AccountBridgeError("keychain_denied");
  }
}

async function fetchGoogleEmailViaUserinfo(
  machine: string | null,
  accessToken: string,
): Promise<string | null> {
  if (!accessToken || /[\r\n"\\]/.test(accessToken)) return null;
  try {
    // 令牌走 curl --config - 的 stdin，不暴露在命令行参数里。
    const stdin = [
      'url = "https://www.googleapis.com/oauth2/v3/userinfo"',
      `header = "Authorization: Bearer ${accessToken}"`,
      "silent",
      "show-error",
      "max-time = 8",
      "",
    ].join("\n");
    const res = await runProcess(machine, {
      program: "/usr/bin/curl",
      args: ["--config", "-"],
      stdin,
      timeout_ms: 10_000,
    });
    if (res.code !== 0 || !res.stdout.trim()) return null;
    const json = JSON.parse(res.stdout);
    return normalizeEmail(json?.email);
  } catch {
    return null;
  }
}

/** 读取并解析 agy 当前激活的 Google OAuth 凭据（用户主动操作时才调用，可能触发一次钥匙串授权）。 */
export async function readActiveAgyCredential(
  machine: string | null,
): Promise<DecodedAgyCredential | null> {
  const raw = await readGenericPasswordSecret(machine, AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT);
  if (raw == null) return null;
  const parsed = parseCredentialPayload(raw);
  if (parsed.isApiKey) {
    throw new AccountBridgeError("api_key_not_supported");
  }
  const email = parsed.email ?? (await fetchGoogleEmailViaUserinfo(machine, parsed.accessToken));
  if (!email) {
    throw new AccountBridgeError("missing_email");
  }
  return {
    contents: parsed.contents,
    email,
    subject: parsed.subject,
    authMethod: parsed.authMethod,
    hasRefreshToken: parsed.hasRefreshToken,
  };
}

/** 把一份已验证的凭据保存到 Smelt 自己的钥匙串保险库中。 */
export async function saveVaultCredential(
  machine: string | null,
  accountId: string,
  contents: string,
): Promise<void> {
  const encoded = encodeKeychainValue(contents);
  await writeGenericPasswordSecret(machine, VAULT_KEYCHAIN_SERVICE, accountId, encoded);
}

/** 从 Smelt 钥匙串保险库读取某账户的凭据原文。 */
export async function readVaultCredential(
  machine: string | null,
  accountId: string,
): Promise<string | null> {
  const raw = await readGenericPasswordSecret(machine, VAULT_KEYCHAIN_SERVICE, accountId);
  if (raw == null) return null;
  const parsed = parseCredentialPayload(raw);
  return parsed.contents;
}

export async function removeVaultCredential(
  machine: string | null,
  accountId: string,
): Promise<void> {
  await deleteGenericPasswordSecret(machine, VAULT_KEYCHAIN_SERVICE, accountId);
}

/** 把目标凭据写回 agy 的活跃钥匙串项，让新启动的 agy 进程与终端立刻使用该账户。 */
export async function activateAgyCredential(
  machine: string | null,
  contents: string,
): Promise<KeychainAttrSnapshot> {
  const encoded = encodeKeychainValue(contents);
  await writeGenericPasswordSecret(machine, AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT, encoded);
  return probeAgyKeychain(machine);
}

export interface AgyLoginSession {
  sessionId: string;
}

export interface ProcessEventsChunk {
  stream: "stdout" | "stderr";
  text: string;
}

export interface ProcessEventsSnapshot {
  chunks: ProcessEventsChunk[];
  exited: boolean;
  code: number | null;
  timed_out: boolean;
}

/** 启动交互式 `agy acp --login` 会话（不立刻关 stdin，等待用户粘回授权码）。 */
export async function startAgyLoginSession(machine: string | null): Promise<AgyLoginSession> {
  try {
    const res = await call(machine, "process.start", {
      program: "agy",
      args: ["acp", "--login"],
      timeout_ms: LOGIN_TIMEOUT_MS,
    });
    return { sessionId: String(res.session_id) };
  } catch (error: any) {
    const msg = String(error?.message ?? error ?? "");
    if (msg.includes("wasn't found") || msg.includes("not_found")) {
      throw new AccountBridgeError("agy_not_found");
    }
    throw error;
  }
}

export async function pollAgyLoginEvents(
  machine: string | null,
  sessionId: string,
): Promise<ProcessEventsSnapshot> {
  return call(machine, "process.events", { session_id: sessionId }, 35_000);
}

export async function submitAgyLoginCode(
  machine: string | null,
  sessionId: string,
  answer: string,
): Promise<void> {
  await call(machine, "process.stdin", {
    session_id: sessionId,
    data: `${answer}\n`,
    close: true,
  });
}

export async function cancelAgyLoginSession(
  machine: string | null,
  sessionId: string,
): Promise<void> {
  await call(machine, "process.kill", { session_id: sessionId }).catch(() => {});
}
