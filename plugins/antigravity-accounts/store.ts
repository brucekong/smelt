// 插件自有 SQLite（~/.smelt/plugin-data/smelt.antigravity-accounts/store.sqlite3）：
// 仅存账户元信息与偏好，不存任何 OAuth 令牌或密文（凭据存在系统钥匙串里）。

import { store } from "smelt/sdk";
import { DEFAULT_RUNNING_SESSION_POLICY } from "./contract.js";
import { machineKey, normalizePolicy, sanitizeDisplayName } from "./model.js";

export interface StoredAccountRow {
  id: string;
  email: string;
  display_name: string | null;
  sort_order: number;
  created_at_ms: number;
  updated_at_ms: number;
}

export interface StoredMachinePrefs {
  selectedAccountId: string | null;
  policy: string;
  lastSyncedFingerprint: string | null;
  lastSyncedEmail: string | null;
}

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS accounts (
    machine TEXT NOT NULL DEFAULT '',
    id TEXT NOT NULL,
    email TEXT NOT NULL,
    display_name TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (machine, id),
    UNIQUE (machine, email)
  );
  CREATE TABLE IF NOT EXISTS prefs (
    machine TEXT NOT NULL DEFAULT '',
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (machine, key)
  );`,
];

let migrated: Promise<void> | null = null;

export function ensureMigrated(): Promise<void> {
  if (!migrated) {
    migrated = store.migrate(MIGRATIONS).catch((err) => {
      migrated = null;
      throw err;
    });
  }
  return migrated;
}

export async function listStoredAccounts(machine: string | null): Promise<StoredAccountRow[]> {
  await ensureMigrated();
  const mk = machineKey(machine);
  const rows = await store.query(
    `SELECT id, email, display_name, sort_order, created_at_ms, updated_at_ms
     FROM accounts
     WHERE machine = ?
     ORDER BY sort_order ASC, created_at_ms ASC`,
    [mk],
  );
  return rows.map((row: any) => ({
    id: String(row.id),
    email: String(row.email),
    display_name: typeof row.display_name === "string" && row.display_name.trim() ? row.display_name : null,
    sort_order: Number(row.sort_order ?? 0),
    created_at_ms: Number(row.created_at_ms ?? 0),
    updated_at_ms: Number(row.updated_at_ms ?? 0),
  }));
}

export async function upsertStoredAccount(
  machine: string | null,
  account: { id: string; email: string; display_name?: string | null },
): Promise<void> {
  await ensureMigrated();
  const mk = machineKey(machine);
  const now = Date.now();
  const existing = await store.query(
    "SELECT id, display_name, sort_order FROM accounts WHERE machine = ? AND id = ?",
    [mk, account.id],
  );
  if (existing.length > 0) {
    const nextName =
      account.display_name !== undefined
        ? sanitizeDisplayName(account.display_name)
        : (existing[0].display_name ?? null);
    await store.execute(
      "UPDATE accounts SET email = ?, display_name = ?, updated_at_ms = ? WHERE machine = ? AND id = ?",
      [account.email, nextName, now, mk, account.id],
    );
    return;
  }
  const [maxRow] = await store.query(
    "SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM accounts WHERE machine = ?",
    [mk],
  );
  const nextOrder = Number(maxRow?.max_order ?? -1) + 1;
  await store.execute(
    `INSERT INTO accounts (machine, id, email, display_name, sort_order, created_at_ms, updated_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [mk, account.id, account.email, sanitizeDisplayName(account.display_name ?? null), nextOrder, now, now],
  );
}

export async function renameStoredAccount(
  machine: string | null,
  accountId: string,
  displayName: string | null,
): Promise<void> {
  await ensureMigrated();
  const mk = machineKey(machine);
  await store.execute(
    "UPDATE accounts SET display_name = ?, updated_at_ms = ? WHERE machine = ? AND id = ?",
    [sanitizeDisplayName(displayName), Date.now(), mk, accountId],
  );
}

export async function deleteStoredAccount(machine: string | null, accountId: string): Promise<void> {
  await ensureMigrated();
  const mk = machineKey(machine);
  await store.execute("DELETE FROM accounts WHERE machine = ? AND id = ?", [mk, accountId]);
}

export async function readMachinePrefs(machine: string | null): Promise<StoredMachinePrefs> {
  await ensureMigrated();
  const mk = machineKey(machine);
  const rows = await store.query("SELECT key, value FROM prefs WHERE machine = ?", [mk]);
  const map = new Map<string, string>();
  for (const row of rows) {
    if (typeof row?.key === "string") {
      map.set(row.key, String(row.value ?? ""));
    }
  }
  return {
    selectedAccountId: map.get("selected_account_id") || null,
    policy: normalizePolicy(map.get("running_session_policy") ?? DEFAULT_RUNNING_SESSION_POLICY),
    lastSyncedFingerprint: map.get("last_synced_fingerprint") || null,
    lastSyncedEmail: map.get("last_synced_email") || null,
  };
}

export async function writeMachinePrefs(
  machine: string | null,
  patch: Partial<StoredMachinePrefs>,
): Promise<void> {
  await ensureMigrated();
  const mk = machineKey(machine);
  const entries: Array<[string, string | null | undefined]> = [
    ["selected_account_id", patch.selectedAccountId],
    ["running_session_policy", patch.policy],
    ["last_synced_fingerprint", patch.lastSyncedFingerprint],
    ["last_synced_email", patch.lastSyncedEmail],
  ];
  const stmts: Array<{ sql: string; params: unknown[] }> = [];
  for (const [key, value] of entries) {
    if (value === undefined) continue;
    if (value === null || value === "") {
      stmts.push({
        sql: "DELETE FROM prefs WHERE machine = ? AND key = ?",
        params: [mk, key],
      });
    } else {
      stmts.push({
        sql: "INSERT INTO prefs (machine, key, value) VALUES (?, ?, ?) ON CONFLICT(machine, key) DO UPDATE SET value = excluded.value",
        params: [mk, key, String(value)],
      });
    }
  }
  if (stmts.length > 0) {
    await store.write(stmts);
  }
}
