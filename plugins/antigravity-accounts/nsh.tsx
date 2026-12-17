// Antigravity 多 Google 账户插件（NSH A2 独立 VM）：
// - 注册设置页 `smelt.antigravity-accounts/settings`（归入 agents 组）
// - 注册跨插件命令（读取状态 / 切换账户 / 导入当前登录 / 添加账户 / 重启空闲会话）
// - 广播 `smelt.antigravity-accounts/changed`，供对话右下角选择器实时同步

import { computed, signal, Text, View } from "nsh";
import {
  acpRestart,
  bootTask,
  clipboardWrite,
  daemonStateStatus,
  DIALOG_SURFACE_CLASS,
  emitEvent,
  initHost,
  onCommand,
  onEvent,
  openUrl,
  registerCommands,
  registerViews,
  run,
  sessionStates,
  SmeltButton,
  SmeltConfirmDialog,
  SmeltDialog,
  SmeltIcon,
  SmeltInput,
  SmeltMenu,
  SmeltMenuItem,
  SmeltMenuSeparator,
  SmeltPageScroll,
  SmeltSection,
  SmeltSectionCell,
  SmeltSettingRow,
  t,
  text,
  theme,
  viewShown,
  waitOnline,
  workspaceDirectory,
} from "smelt/sdk";

import {
  ACCOUNTS_CHANGED_EVENT,
  ADD_CMD_NAME,
  GET_STATE_CMD_NAME,
  RESTART_SESSIONS_CMD_NAME,
  RUNNING_SESSION_POLICIES,
  SELECT_CMD_NAME,
  SETTINGS_NAME,
  SETTINGS_VIEW,
  SYNC_CMD_NAME,
} from "./contract.js";
import {
  AccountBridgeError,
  activateAgyCredential,
  cancelAgyLoginSession,
  isMacOsHost,
  pollAgyLoginEvents,
  probeAgyKeychain,
  readActiveAgyCredential,
  readVaultCredential,
  removeVaultCredential,
  saveVaultCredential,
  startAgyLoginSession,
  submitAgyLoginCode,
} from "./keychain.ts";
import {
  accountIdForEmail,
  accountPrimaryLabel,
  buildAccountViewState,
  classifyAntigravitySessions,
  extractAgyLoginUrl,
  filterAccounts,
  machineKey,
  normalizePolicy,
  sanitizeAgyLoginAnswer,
  splitLinesChunk,
} from "./model.js";
import {
  deleteStoredAccount,
  listStoredAccounts,
  readMachinePrefs,
  renameStoredAccount,
  upsertStoredAccount,
  writeMachinePrefs,
} from "./store.ts";

const LOCAL: string | null = null;
const QUOTA_REFRESH_CMD = "smelt.quota/refresh";

export interface AccountItem {
  id: string;
  email: string;
  display_name: string | null;
  isCurrent: boolean;
}

export interface AccountViewState {
  supported: boolean;
  policy: string;
  keychainPresent: boolean;
  activeAccountId: string | null;
  selectedAccountId: string | null;
  hasUnsavedLogin: boolean;
  accounts: AccountItem[];
}

const emptyState = (supported = true): AccountViewState => ({
  supported,
  policy: "restart_idle",
  keychainPresent: false,
  activeAccountId: null,
  selectedAccountId: null,
  hasUnsavedLogin: false,
  accounts: [],
});

const localState = signal<AccountViewState>(emptyState(isMacOsHost(LOCAL)));
const loading = signal(false);
const busyAction = signal<string | null>(null);
const addingAccount = signal(false);
const loginFlow = signal<{
  sessionId: string;
  phase: "starting" | "waiting" | "verifying";
  url: string | null;
} | null>(null);
const loginCodeDraft = signal("");
const loginCodeError = signal<string | null>(null);
const loginLinkCopied = signal(false);
const searchQuery = signal("");
const errorBanner = signal<string | null>(null);
const statusBanner = signal<string | null>(null);

const renameTarget = signal<AccountItem | null>(null);
const renameDraft = signal("");
const removeTarget = signal<AccountItem | null>(null);
const askRestartDialog = signal<{
  machine: string | null;
  accountLabel: string;
  idleIds: string[];
} | null>(null);

const stateCache = new Map<string, AccountViewState>();
const mutationChains = new Map<string, Promise<unknown>>();
let settingsWasShown = false;

function serialize<T>(machine: string | null, fn: () => Promise<T>): Promise<T> {
  const mk = machineKey(machine);
  const prev = mutationChains.get(mk) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  mutationChains.set(mk, settled);
  return next;
}

function formatBridgeError(error: any): string {
  if (error instanceof AccountBridgeError) {
    switch (error.code) {
      case "not_signed_in":
        return t("error.not_signed_in");
      case "api_key_not_supported":
        return t("error.api_key_not_supported");
      case "missing_email":
        return t("error.missing_email");
      case "missing_vault_credential":
        return t("error.missing_vault_credential");
      case "keychain_denied":
        return t("error.keychain_denied");
      case "agy_not_found":
        return t("error.agy_not_found");
      case "login_timeout":
        return t("error.login_timeout");
      case "login_failed":
        return t("error.login_failed", { reason: error.message || "unknown" });
      default:
        return error.message || String(error);
    }
  }
  return error?.message ?? String(error);
}

function publishState(machine: string | null, next: AccountViewState) {
  const mk = machineKey(machine);
  stateCache.set(mk, next);
  if (mk === "") {
    localState.set(next);
  }
  void emitEvent(ACCOUNTS_CHANGED_EVENT, { machine: machine ?? null, state: next }).catch(() => {});
}

async function computeState(machine: string | null): Promise<AccountViewState> {
  const supported = isMacOsHost(machine);
  const [accounts, prefs] = await Promise.all([
    listStoredAccounts(machine),
    readMachinePrefs(machine),
  ]);
  const probe = supported
    ? await probeAgyKeychain(machine).catch(() => ({
        present: false,
        fingerprint: null,
        createdAt: null,
        modifiedAt: null,
      }))
    : { present: false, fingerprint: null, createdAt: null, modifiedAt: null };
  const next = buildAccountViewState({
    accounts,
    selectedAccountId: prefs.selectedAccountId,
    policy: prefs.policy,
    keychainPresent: probe.present,
    keychainFingerprint: probe.fingerprint,
    lastSyncedFingerprint: prefs.lastSyncedFingerprint,
    lastSyncedEmail: prefs.lastSyncedEmail,
    supported,
  });
  publishState(machine, next);
  return next;
}

function notifyQuotaRefresh() {
  void run(QUOTA_REFRESH_CMD, { target: "antigravity" }).catch(() => {});
}

async function restartSessions(machine: string | null, sessionIds: string[]): Promise<string[]> {
  const restarted: string[] = [];
  for (const sid of sessionIds) {
    try {
      await acpRestart(machine, sid);
      restarted.push(sid);
    } catch (err) {
      console.error(`[antigravity-accounts] 重启会话 ${sid} 失败：`, err);
    }
  }
  return restarted;
}

/** 导入/更新本机 agy 当前激活的 Google 登录到保险库与 SQLite。 */
async function syncCurrentLogin(
  machine: string | null,
  opts?: { allowAbsent?: boolean },
): Promise<{ state: AccountViewState; account: { id: string; email: string } | null }> {
  return serialize(machine, async () => {
    if (!isMacOsHost(machine)) {
      const st = await computeState(machine);
      return { state: st, account: null };
    }
    const cred = await readActiveAgyCredential(machine);
    if (!cred) {
      if (opts?.allowAbsent) {
        const st = await computeState(machine);
        return { state: st, account: null };
      }
      throw new AccountBridgeError("not_signed_in");
    }
    const id = accountIdForEmail(cred.email);
    await saveVaultCredential(machine, id, cred.contents);
    await upsertStoredAccount(machine, { id, email: cred.email });
    const probe = await probeAgyKeychain(machine);
    await writeMachinePrefs(machine, {
      selectedAccountId: id,
      lastSyncedFingerprint: probe.fingerprint,
      lastSyncedEmail: cred.email,
    });
    const st = await computeState(machine);
    return { state: st, account: { id, email: cred.email } };
  });
}

async function applySessionPolicyAfterSwitch(
  machine: string | null,
  policy: string,
  opts?: { restartIdleOverride?: boolean },
): Promise<{ restartedIds: string[]; busyIds: string[]; pendingRestartIds: string[] }> {
  const { idleIds, busyIds } = classifyAntigravitySessions(
    workspaceDirectory(machine),
    sessionStates(machine),
    daemonStateStatus,
  );
  if (idleIds.length === 0) {
    return { restartedIds: [], busyIds, pendingRestartIds: [] };
  }
  if (opts?.restartIdleOverride === true || policy === "restart_idle") {
    const restartedIds = await restartSessions(machine, idleIds);
    return { restartedIds, busyIds, pendingRestartIds: [] };
  }
  if (opts?.restartIdleOverride === false || policy === "keep_running") {
    return { restartedIds: [], busyIds, pendingRestartIds: [] };
  }
  return { restartedIds: [], busyIds, pendingRestartIds: idleIds };
}

/** 切换到已保存的某个账户：先把当前活凭据存回保险库防丢 token，再把目标凭据写入 agy 钥匙串。 */
async function selectAccount(
  machine: string | null,
  accountId: string,
  opts?: { restartIdleOverride?: boolean },
): Promise<{
  state: AccountViewState;
  account: AccountItem;
  restartedIds: string[];
  busyIds: string[];
  pendingRestartIds: string[];
}> {
  return serialize(machine, async () => {
    if (!isMacOsHost(machine)) {
      throw new Error(t("accounts.unsupported_os"));
    }
    const [accounts, prefs] = await Promise.all([
      listStoredAccounts(machine),
      readMachinePrefs(machine),
    ]);
    const target = accounts.find((a) => a.id === accountId);
    if (!target) {
      throw new Error("Account not found.");
    }

    // 切走前如果 agy 钥匙串有较新变化（例如自动刷新了 token 或外部 TUI 换过号），先顺手备份一份。
    const beforeProbe = await probeAgyKeychain(machine);
    if (
      beforeProbe.present &&
      beforeProbe.fingerprint &&
      beforeProbe.fingerprint !== prefs.lastSyncedFingerprint
    ) {
      try {
        const live = await readActiveAgyCredential(machine);
        if (live) {
          const liveId = accountIdForEmail(live.email);
          await saveVaultCredential(machine, liveId, live.contents);
          await upsertStoredAccount(machine, { id: liveId, email: live.email });
        }
      } catch {
        // 备份失败不阻塞用户明确发起的切换动作。
      }
    }

    const vaultContents = await readVaultCredential(machine, accountId);
    if (!vaultContents) {
      throw new AccountBridgeError("missing_vault_credential");
    }

    const afterProbe = await activateAgyCredential(machine, vaultContents);
    await writeMachinePrefs(machine, {
      selectedAccountId: accountId,
      lastSyncedFingerprint: afterProbe.fingerprint,
      lastSyncedEmail: target.email,
    });

    const st = await computeState(machine);
    const policyOutcome = await applySessionPolicyAfterSwitch(machine, prefs.policy, opts);
    notifyQuotaRefresh();

    const item = st.accounts.find((a) => a.id === accountId) ?? {
      id: target.id,
      email: target.email,
      display_name: target.display_name,
      isCurrent: true,
    };
    return { state: st, account: item, ...policyOutcome };
  });
}

/** 启动交互式 Google OAuth 登录（`agy acp --login`）：先备份当前账号，再等用户粘回授权码。 */
async function startInteractiveAddAccount(machine: string | null): Promise<{
  state: AccountViewState;
  account: { id: string; email: string };
  restartedIds: string[];
  busyIds: string[];
  pendingRestartIds: string[];
} | null> {
  return serialize(machine, async () => {
    if (!isMacOsHost(machine)) {
      throw new Error(t("accounts.unsupported_os"));
    }
    const prefs = await readMachinePrefs(machine);
    const beforeProbe = await probeAgyKeychain(machine);
    let previousEmail: string | null = null;
    if (beforeProbe.present) {
      try {
        const existing = await readActiveAgyCredential(machine);
        if (existing) {
          previousEmail = existing.email;
          const existingId = accountIdForEmail(existing.email);
          await saveVaultCredential(machine, existingId, existing.contents);
          await upsertStoredAccount(machine, { id: existingId, email: existing.email });
        }
      } catch (err) {
        if (err instanceof AccountBridgeError && err.code === "keychain_denied") {
          throw err;
        }
      }
    }

    const { sessionId } = await startAgyLoginSession(machine);
    loginFlow.set({ sessionId, phase: "starting", url: null });
    loginCodeDraft.set("");
    loginCodeError.set(null);
    loginLinkCopied.set(false);

    let lineRest = "";
    let tailOutput = "";
    let exited = false;
    let exitCode: number | null = null;
    let timedOut = false;

    try {
      while (!exited) {
        const ev = await pollAgyLoginEvents(machine, sessionId);
        // 若用户已点取消，停止等待并结束。
        if (loginFlow()?.sessionId !== sessionId) {
          return null;
        }
        for (const chunk of ev.chunks ?? []) {
          const text = String(chunk?.text ?? "");
          tailOutput = (tailOutput + text).slice(-4000);
          const { lines, rest } = splitLinesChunk(lineRest, text);
          lineRest = rest;
          for (const line of lines) {
            const url = extractAgyLoginUrl(line);
            if (url) {
              const cur = loginFlow();
              if (cur && cur.sessionId === sessionId && !cur.url) {
                loginFlow.set({ sessionId, phase: "waiting", url });
                void openUrl(url).catch(() => {});
              }
            }
          }
        }
        // 处理最后一行尚未换行的输出
        const tailUrl = extractAgyLoginUrl(lineRest);
        if (tailUrl) {
          const cur = loginFlow();
          if (cur && cur.sessionId === sessionId && !cur.url) {
            loginFlow.set({ sessionId, phase: "waiting", url: tailUrl });
            void openUrl(tailUrl).catch(() => {});
          }
        }
        exited = Boolean(ev.exited);
        exitCode = ev.code ?? null;
        timedOut = Boolean(ev.timed_out);
      }

      if (loginFlow()?.sessionId !== sessionId) {
        return null;
      }
      if (timedOut) {
        throw new AccountBridgeError("login_timeout");
      }
      if (exitCode !== 0) {
        const reason = tailOutput.trim().split(/\r?\n/).find((l) => l.trim().length > 0) ?? `exit ${exitCode ?? "signal"}`;
        throw new AccountBridgeError("login_failed", reason);
      }

      const cred = await readActiveAgyCredential(machine);
      if (!cred) {
        throw new AccountBridgeError("not_signed_in");
      }
      const id = accountIdForEmail(cred.email);
      await saveVaultCredential(machine, id, cred.contents);
      await upsertStoredAccount(machine, { id, email: cred.email });
      const afterProbe = await probeAgyKeychain(machine);
      await writeMachinePrefs(machine, {
        selectedAccountId: id,
        lastSyncedFingerprint: afterProbe.fingerprint,
        lastSyncedEmail: cred.email,
      });

      const st = await computeState(machine);
      const changedAccount = previousEmail != null && previousEmail !== cred.email;
      const policyOutcome = changedAccount
        ? await applySessionPolicyAfterSwitch(machine, prefs.policy)
        : { restartedIds: [], busyIds: [], pendingRestartIds: [] };
      notifyQuotaRefresh();
      return { state: st, account: { id, email: cred.email }, ...policyOutcome };
    } catch (err) {
      if (loginFlow()?.sessionId === sessionId && !exited) {
        await cancelAgyLoginSession(machine, sessionId);
      }
      throw err;
    } finally {
      if (loginFlow()?.sessionId === sessionId) {
        loginFlow.set(null);
      }
    }
  });
}

async function cancelInteractiveLogin() {
  const cur = loginFlow();
  loginFlow.set(null);
  loginCodeDraft.set("");
  loginCodeError.set(null);
  loginLinkCopied.set(false);
  addingAccount.set(false);
  if (cur?.sessionId) {
    await cancelAgyLoginSession(LOCAL, cur.sessionId);
  }
}

async function submitInteractiveLoginCode() {
  const cur = loginFlow();
  if (!cur || cur.phase !== "waiting") return;
  const answer = sanitizeAgyLoginAnswer(loginCodeDraft());
  if (!answer) {
    loginCodeError.set(t("login.invalid_code"));
    return;
  }
  loginCodeError.set(null);
  loginFlow.set({ ...cur, phase: "verifying" });
  try {
    await submitAgyLoginCode(LOCAL, cur.sessionId, answer);
  } catch (err) {
    if (loginFlow()?.sessionId === cur.sessionId) {
      loginFlow.set({ ...cur, phase: "waiting" });
      loginCodeError.set(formatBridgeError(err));
    }
  }
}

async function renameAccount(machine: string | null, accountId: string, displayName: string) {
  return serialize(machine, async () => {
    await renameStoredAccount(machine, accountId, displayName);
    return computeState(machine);
  });
}

async function removeAccount(machine: string | null, accountId: string) {
  return serialize(machine, async () => {
    await removeVaultCredential(machine, accountId);
    await deleteStoredAccount(machine, accountId);
    const prefs = await readMachinePrefs(machine);
    if (prefs.selectedAccountId === accountId) {
      await writeMachinePrefs(machine, { selectedAccountId: null });
    }
    return computeState(machine);
  });
}

async function setRunningSessionPolicy(machine: string | null, policy: string) {
  return serialize(machine, async () => {
    await writeMachinePrefs(machine, { policy: normalizePolicy(policy) });
    return computeState(machine);
  });
}

function summarizeSwitchStatus(
  accountLabel: string,
  restartedCount: number,
  busyCount: number,
): string {
  if (restartedCount > 0 && busyCount > 0) {
    return t("status.switched_restarted_busy", {
      account: accountLabel,
      count: restartedCount,
      busy: busyCount,
    });
  }
  if (restartedCount > 0) {
    return t("status.switched_restarted", { account: accountLabel, count: restartedCount });
  }
  if (busyCount > 0) {
    return t("status.switched_busy", { account: accountLabel, busy: busyCount });
  }
  return t("status.switched", { account: accountLabel });
}

// ---- 跨插件命令与宿主生命周期 ----

function normalizeMachineArg(args: any): string | null {
  return typeof args?.machine === "string" && args.machine.length > 0 ? args.machine : null;
}

onCommand(async ({ name, args }) => {
  const machine = normalizeMachineArg(args);
  if (name === GET_STATE_CMD_NAME) {
    const refresh = Boolean(args?.refresh);
    const mk = machineKey(machine);
    if (!refresh && stateCache.has(mk)) {
      return stateCache.get(mk);
    }
    return computeState(machine);
  }
  if (name === SELECT_CMD_NAME) {
    const accountId = typeof args?.accountId === "string" ? args.accountId : "";
    if (!accountId) throw new Error("accountId is required");
    const restartIdleOverride =
      typeof args?.restartIdle === "boolean" ? args.restartIdle : undefined;
    return selectAccount(machine, accountId, { restartIdleOverride });
  }
  if (name === SYNC_CMD_NAME) {
    return syncCurrentLogin(machine);
  }
  if (name === ADD_CMD_NAME) {
    return startInteractiveAddAccount(machine);
  }
  if (name === RESTART_SESSIONS_CMD_NAME) {
    const ids = Array.isArray(args?.sessionIds)
      ? args.sessionIds.filter((s: any) => typeof s === "string" && s.length > 0)
      : [];
    const restartedIds = await restartSessions(machine, ids);
    return { restartedIds };
  }
  return null;
});

async function refreshLocalUi() {
  loading.set(true);
  errorBanner.set(null);
  try {
    await computeState(LOCAL);
  } catch (err) {
    errorBanner.set(formatBridgeError(err));
  } finally {
    loading.set(false);
  }
}

onEvent((event) => {
  if (event?.type === "shown_views_changed") {
    const shown = viewShown(SETTINGS_VIEW);
    if (shown && !settingsWasShown) {
      void refreshLocalUi();
    }
    settingsWasShown = shown;
  }
}, ["shown_views_changed"]);

bootTask(async () => {
  await initHost(["views", "machines", "connections"]);
  await registerViews([
    {
      name: SETTINGS_NAME,
      export: SETTINGS_NAME,
      title: text("title"),
      icon: "icons/agent-antigravity.svg",
      settings: {
        group: "agents",
        keywords: [
          "antigravity",
          "agy",
          "google",
          "account",
          "oauth",
          "login",
          "账户",
          "账号",
          "登录",
          "切换",
        ],
      },
    },
  ]);
  await registerCommands(
    [
      {
        name: GET_STATE_CMD_NAME,
        title: text("command.get_state"),
        requires_args: true,
        args: ["machine", "refresh"],
      },
      {
        name: SELECT_CMD_NAME,
        title: text("command.select"),
        requires_args: true,
        args: ["machine", "accountId", "restartIdle"],
      },
      {
        name: SYNC_CMD_NAME,
        title: text("command.sync"),
        requires_args: true,
        args: ["machine"],
      },
      {
        name: ADD_CMD_NAME,
        title: text("command.add"),
        requires_args: true,
        args: ["machine"],
      },
      {
        name: RESTART_SESSIONS_CMD_NAME,
        title: text("command.restart_sessions"),
        requires_args: true,
        args: ["machine", "sessionIds"],
      },
    ],
    text("title"),
  );
  if (await waitOnline(LOCAL, 0)) {
    void computeState(LOCAL).catch(() => {});
  }
});

// ---- 设置页 UI（参照 Orca Antigravity 账户面板 + Smelt 视觉语言） ----

function policyLabel(policy: string): string {
  if (policy === "keep_running") return t("policy.keep_running");
  if (policy === "ask") return t("policy.ask");
  return t("policy.restart_idle");
}

function PolicyDropdown(props: { value: string; disabled: boolean; onSelect: (next: string) => void }) {
  const look = theme;
  const open = signal(false);
  return (
    <SmeltMenu
      placement="bottom"
      align="end"
      popupStyle={{ minWidth: 180 }}
      onOpenChange={({ open: next }: { open: boolean }) => open.set(Boolean(next))}
      trigger={
        <View
          role="button"
          accessibilityLabel={policyLabel(props.value)}
          style={{
            height: 28,
            paddingLeft: 10,
            paddingRight: 8,
            gap: 8,
            borderRadius: look().radius.md,
            borderWidth: 1,
            borderColor: look().palette.hair,
            backgroundColor: open() ? look().palette.soft_hover : look().palette.button_secondary[0],
            flexDirection: "row",
            alignItems: "center",
            opacity: props.disabled ? 0.5 : 1,
            cursor: "default",
          }}
          hoverStyle={props.disabled ? undefined : { backgroundColor: look().palette.button_secondary[1] }}
        >
          <Text class="text-(length:--type-ui) leading-(--leading-ui) text-foreground">
            {policyLabel(props.value)}
          </Text>
          <SmeltIcon path="icons/chevron-down.svg" size={12} color={look().palette.muted} />
        </View>
      }
    >
      {RUNNING_SESSION_POLICIES.map((p) => (
        <SmeltMenuItem
          key={p}
          label={policyLabel(p)}
          checked={props.value === p}
          disabled={props.disabled}
          onSelect={() => props.onSelect(p)}
        />
      ))}
    </SmeltMenu>
  );
}

function AccountCard(props: {
  account: () => AccountItem;
  disabled: () => boolean;
  onSwitch: (account: AccountItem) => void;
  onResync: () => void;
  onRename: (account: AccountItem) => void;
  onRemove: (account: AccountItem) => void;
}) {
  const look = theme;
  const acc = props.account;
  const primary = () => accountPrimaryLabel(acc());
  const hasCustomName = () => Boolean(acc().display_name && acc().display_name !== acc().email);

  return (
    <View
      role="button"
      accessibilityLabel={primary()}
      onPress={() => {
        if (!props.disabled() && !acc().isCurrent) {
          props.onSwitch(acc());
        }
      }}
      style={{
        paddingHorizontal: 14,
        paddingVertical: 11,
        borderRadius: look().radius.lg,
        borderWidth: 1,
        borderColor: acc().isCurrent ? look().palette.border : look().palette.hair,
        backgroundColor: acc().isCurrent ? look().palette.surface : look().palette.bg,
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        opacity: props.disabled() ? 0.65 : 1,
        cursor: "default",
      }}
      hoverStyle={
        props.disabled() || acc().isCurrent
          ? undefined
          : { backgroundColor: look().palette.row_hover }
      }
    >
      <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0 }}>
          <Text
            class="text-(length:--type-ui) leading-(--leading-ui) font-[530] text-foreground"
            style={{ numberOfLines: 1 }}
          >
            {primary()}
          </Text>
          <If when={acc().isCurrent}>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingHorizontal: 6,
                paddingVertical: 2,
                borderRadius: look().radius.xs,
                backgroundColor: look().palette.bg_inverse,
              }}
            >
              <SmeltIcon path="icons/check.svg" size={10} color={look().palette.text_inverse} />
              <Text
                class="text-(length:--type-small) leading-(--leading-small) font-[530]"
                style={{ color: look().palette.text_inverse }}
              >
                {t("accounts.current_badge")}
              </Text>
            </View>
          </If>
        </View>

        <Text
          class="text-(length:--type-text-xsmall) leading-(--leading-text-xsmall) text-muted-foreground"
          style={{ numberOfLines: 1 }}
        >
          {hasCustomName()
            ? `${acc().email} · ${acc().isCurrent ? t("accounts.active_hint") : t("accounts.inactive_hint")}`
            : acc().isCurrent
              ? t("accounts.active_hint")
              : t("accounts.inactive_hint")}
        </Text>
      </View>

      <SmeltMenu
        placement="bottom"
        align="end"
        popupStyle={{ minWidth: 184 }}
        trigger={
          <SmeltButton
            variant="quiet"
            size="sm"
            icon="icons/ellipsis.svg"
            disabled={props.disabled()}
            accessibilityLabel={primary()}
          />
        }
      >
        <If when={!acc().isCurrent}>
          <SmeltMenuItem
            label={t("menu.switch")}
            icon="icons/check.svg"
            disabled={props.disabled()}
            onSelect={() => props.onSwitch(acc())}
          />
        </If>
        <If when={acc().isCurrent}>
          <SmeltMenuItem
            label={t("menu.resync")}
            icon="icons/refresh.svg"
            disabled={props.disabled()}
            onSelect={props.onResync}
          />
        </If>
        <SmeltMenuItem
          label={t("menu.rename")}
          icon="icons/pencil.svg"
          disabled={props.disabled()}
          onSelect={() => props.onRename(acc())}
        />
        <SmeltMenuSeparator />
        <SmeltMenuItem
          label={t("menu.remove")}
          icon="icons/trash.svg"
          danger
          disabled={props.disabled()}
          onSelect={() => props.onRemove(acc())}
        />
      </SmeltMenu>
    </View>
  );
}

export function settings() {
  const look = theme;
  const st = localState;
  const filteredAccounts = computed(() => filterAccounts(st().accounts, searchQuery()));
  const anyBusy = computed(() => loading() || busyAction() != null || addingAccount());

  const handleSyncCurrent = async () => {
    busyAction.set("sync");
    errorBanner.set(null);
    statusBanner.set(null);
    try {
      const res = await syncCurrentLogin(LOCAL);
      if (res.account) {
        statusBanner.set(t("status.imported", { account: res.account.email }));
      }
    } catch (err) {
      errorBanner.set(formatBridgeError(err));
    } finally {
      busyAction.set(null);
    }
  };

  const handleAddAccount = async () => {
    addingAccount.set(true);
    errorBanner.set(null);
    statusBanner.set(null);
    try {
      const res = await startInteractiveAddAccount(LOCAL);
      if (!res) return;
      statusBanner.set(t("status.added", { account: res.account.email }));
      if (res.pendingRestartIds.length > 0) {
        askRestartDialog.set({
          machine: LOCAL,
          accountLabel: res.account.email,
          idleIds: res.pendingRestartIds,
        });
      }
    } catch (err) {
      errorBanner.set(formatBridgeError(err));
    } finally {
      addingAccount.set(false);
    }
  };

  const handleSwitch = async (account: AccountItem) => {
    busyAction.set(`switch:${account.id}`);
    errorBanner.set(null);
    statusBanner.set(null);
    try {
      const res = await selectAccount(LOCAL, account.id);
      const label = accountPrimaryLabel(res.account);
      statusBanner.set(summarizeSwitchStatus(label, res.restartedIds.length, res.busyIds.length));
      if (res.pendingRestartIds.length > 0) {
        askRestartDialog.set({
          machine: LOCAL,
          accountLabel: label,
          idleIds: res.pendingRestartIds,
        });
      }
    } catch (err) {
      errorBanner.set(formatBridgeError(err));
    } finally {
      busyAction.set(null);
    }
  };

  const handleConfirmRename = async () => {
    const target = renameTarget();
    if (!target) return;
    busyAction.set("rename");
    errorBanner.set(null);
    try {
      await renameAccount(LOCAL, target.id, renameDraft());
      renameTarget.set(null);
    } catch (err) {
      errorBanner.set(formatBridgeError(err));
    } finally {
      busyAction.set(null);
    }
  };

  const handleConfirmRemove = async () => {
    const target = removeTarget();
    if (!target) return;
    busyAction.set("remove");
    errorBanner.set(null);
    try {
      await removeAccount(LOCAL, target.id);
      removeTarget.set(null);
    } catch (err) {
      errorBanner.set(formatBridgeError(err));
    } finally {
      busyAction.set(null);
    }
  };

  const handleConfirmRestartIdle = async () => {
    const pending = askRestartDialog();
    if (!pending) return;
    busyAction.set("restart");
    try {
      const restarted = await restartSessions(pending.machine, pending.idleIds);
      statusBanner.set(t("status.restarted_idle", { count: restarted.length }));
    } finally {
      askRestartDialog.set(null);
      busyAction.set(null);
    }
  };

  const handlePolicyChange = async (nextPolicy: string) => {
    busyAction.set("policy");
    errorBanner.set(null);
    try {
      await setRunningSessionPolicy(LOCAL, nextPolicy);
    } catch (err) {
      errorBanner.set(formatBridgeError(err));
    } finally {
      busyAction.set(null);
    }
  };

  return (
    <View
      style={{
        flex: 1,
        width: "100%",
        height: "100%",
        minWidth: 0,
        minHeight: 0,
      }}
    >
      <SmeltPageScroll>
      {/* 顶部标题区：Antigravity 标志 + 简介 + 刷新按钮 */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "flex-start",
          justifyContent: "space-between",
          gap: 12,
        }}
      >
        <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <SmeltIcon path="icons/agent-antigravity.svg" size={18} color={look().palette.text} />
            <Text class="text-(length:--type-body) leading-(--leading-body) font-[600] text-foreground">
              {t("title")}
            </Text>
          </View>
          <Text class="text-(length:--type-text-small) leading-(--leading-text-small) text-muted-foreground">
            {t("subtitle")}
          </Text>
        </View>
        <SmeltButton
          variant="quiet"
          size="sm"
          icon="icons/refresh.svg"
          loading={loading()}
          disabled={anyBusy()}
          tooltip={t("accounts.refresh")}
          onPress={() => void refreshLocalUi()}
        />
      </View>

      {/* 状态与错误提示 */}
      <If when={errorBanner() != null}>
        <View
          class="rounded-(--radius-md) border border-bad bg-card"
          style={{
            paddingHorizontal: 12,
            paddingVertical: 10,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
          }}
        >
          <SmeltIcon path="icons/circle-alert.svg" size={14} color={look().palette.bad} />
          <Text class="min-w-0 flex-1 text-(length:--type-text-xsmall) leading-(--leading-text-xsmall) text-bad">
            {errorBanner() ?? ""}
          </Text>
        </View>
      </If>

      <If when={statusBanner() != null}>
        <View
          class="rounded-(--radius-md) border bg-card"
          style={{
            borderColor: look().palette.hair,
            paddingHorizontal: 12,
            paddingVertical: 10,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
          }}
        >
          <SmeltIcon path="icons/circle-check.svg" size={14} color={look().palette.good} />
          <Text class="min-w-0 flex-1 text-(length:--type-text-xsmall) leading-(--leading-text-xsmall) text-foreground">
            {statusBanner() ?? ""}
          </Text>
        </View>
      </If>

      <If when={!st().supported}>
        <SmeltSection>
          <SmeltSectionCell>
            <SmeltSettingRow title={t("title")} description={t("accounts.unsupported_os")} />
          </SmeltSectionCell>
        </SmeltSection>
      </If>

      <If when={st().supported}>
        <SmeltSection>
          {/* 1. 登录方式 */}
          <SmeltSectionCell>
            <SmeltSettingRow title={t("login_method.title")}>
              <View
                style={{
                  height: 28,
                  paddingHorizontal: 10,
                  borderRadius: look().radius.md,
                  borderWidth: 1,
                  borderColor: look().palette.hair,
                  backgroundColor: look().palette.surface,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                }}
              >
                <Text class="text-(length:--type-ui) leading-(--leading-ui) text-foreground">
                  {t("login_method.google")}
                </Text>
              </View>
            </SmeltSettingRow>
          </SmeltSectionCell>

          {/* 2. 账户列表与添加入口 */}
          <SmeltSectionCell divider style={{ paddingVertical: 14, gap: 12 }}>
            <View
              style={{
                flexDirection: "row",
                alignItems: "flex-start",
                justifyContent: "space-between",
                gap: 12,
              }}
            >
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <Text class="text-(length:--type-ui) leading-(--leading-ui) font-[530] text-foreground">
                  {t("accounts.title")}
                </Text>
                <Text class="text-(length:--type-text-xsmall) leading-(--leading-text-xsmall) text-muted-foreground">
                  {t("accounts.description")}
                </Text>
              </View>
              <SmeltButton
                variant="secondary"
                size="md"
                icon="icons/plus.svg"
                loading={addingAccount()}
                disabled={anyBusy()}
                label={addingAccount() ? t("accounts.adding") : t("accounts.add")}
                onPress={() => void handleAddAccount()}
              />
            </View>

            <If when={loginFlow() != null}>
              <View
                class="rounded-(--radius-lg) border"
                style={{
                  borderColor: look().palette.border,
                  backgroundColor: look().palette.surface,
                  paddingHorizontal: 14,
                  paddingVertical: 12,
                  gap: 10,
                }}
              >
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "flex-start",
                    justifyContent: "space-between",
                    gap: 10,
                  }}
                >
                  <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                    <Text class="text-(length:--type-ui) leading-(--leading-ui) font-[530] text-foreground">
                      {t("login.title")}
                    </Text>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      <SmeltIcon path="icons/loader.svg" size={12} color={look().palette.accent} />
                      <Text class="min-w-0 flex-1 text-(length:--type-text-xsmall) leading-(--leading-text-xsmall) text-muted-foreground">
                        {loginFlow()?.phase === "verifying"
                          ? t("login.verifying")
                          : loginFlow()?.url
                            ? t("login.waiting")
                            : t("login.starting")}
                      </Text>
                    </View>
                  </View>
                  <SmeltButton
                    variant="quiet"
                    size="sm"
                    icon="icons/close.svg"
                    tooltip={t("login.cancel")}
                    onPress={() => void cancelInteractiveLogin()}
                  />
                </View>

                <If when={Boolean(loginFlow()?.url) || loginFlow()?.phase === "verifying"}>
                  <View style={{ gap: 6 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                      <SmeltInput
                        autoFocus
                        class="flex-1 min-w-0"
                        value={loginCodeDraft()}
                        disabled={loginFlow()?.phase === "verifying"}
                        invalid={loginCodeError() != null}
                        placeholder={t("login.code_placeholder")}
                        onChange={({ value }) => {
                          loginCodeDraft.set(value);
                          if (loginCodeError() != null) loginCodeError.set(null);
                        }}
                        onSubmit={() => void submitInteractiveLoginCode()}
                      />
                      <SmeltButton
                        variant="secondary"
                        size="md"
                        loading={loginFlow()?.phase === "verifying"}
                        disabled={
                          loginFlow()?.phase === "verifying" || !loginCodeDraft().trim()
                        }
                        label={t("login.continue")}
                        onPress={() => void submitInteractiveLoginCode()}
                      />
                    </View>

                    <If when={loginCodeError() != null}>
                      <Text class="text-(length:--type-text-xsmall) leading-(--leading-text-xsmall) text-bad">
                        {loginCodeError() ?? ""}
                      </Text>
                    </If>

                    <If when={Boolean(loginFlow()?.url)}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <Text class="text-(length:--type-text-xsmall) leading-(--leading-text-xsmall) text-muted-foreground">
                          {t("login.not_opened")}
                        </Text>
                        <SmeltButton
                          variant="quiet"
                          size="sm"
                          icon={loginLinkCopied() ? "icons/check.svg" : "icons/copy.svg"}
                          label={loginLinkCopied() ? t("login.copied_link") : t("login.copy_link")}
                          onPress={() => {
                            const url = loginFlow()?.url;
                            if (!url) return;
                            void clipboardWrite(url)
                              .then(() => loginLinkCopied.set(true))
                              .catch(() => {});
                          }}
                        />
                      </View>
                    </If>
                  </View>
                </If>
              </View>
            </If>

            {/* 检测到 agy 已有登录但未保存到列表时，给一键导入按钮 */}
            <If when={st().hasUnsavedLogin}>
              <View
                class="rounded-(--radius-lg) border"
                style={{
                  borderColor: look().palette.border,
                  backgroundColor: look().palette.surface,
                  paddingHorizontal: 14,
                  paddingVertical: 10,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 12,
                }}
              >
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <Text class="text-(length:--type-ui) leading-(--leading-ui) font-[530] text-foreground">
                    {t("accounts.unsaved_title")}
                  </Text>
                  <Text class="text-(length:--type-text-xsmall) leading-(--leading-text-xsmall) text-muted-foreground">
                    {t("accounts.unsaved_description")}
                  </Text>
                </View>
                <SmeltButton
                  variant="secondary"
                  size="sm"
                  loading={busyAction() === "sync"}
                  disabled={anyBusy()}
                  label={t("accounts.sync_current")}
                  onPress={() => void handleSyncCurrent()}
                />
              </View>
            </If>

            {/* 搜索框（带账户数量计数） */}
            <If when={st().accounts.length > 0}>
              <View
                style={{
                  height: 32,
                  paddingHorizontal: 10,
                  borderRadius: look().radius.md,
                  borderWidth: 1,
                  borderColor: look().palette.hair,
                  backgroundColor: look().palette.bg,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                }}
              >
                <SmeltIcon path="icons/search.svg" size={13} color={look().palette.faint} />
                <SmeltInput
                  bare
                  size="sm"
                  class="flex-1 min-w-0"
                  value={searchQuery()}
                  placeholder={t("accounts.search_placeholder")}
                  onChange={({ value }) => searchQuery.set(value)}
                />
                <Text class="text-(length:--type-small) leading-(--leading-small) text-muted-foreground">
                  {String(filteredAccounts().length)}
                </Text>
              </View>
            </If>

            {/* 账户卡片列表 / 空态 */}
            <If
              when={st().accounts.length > 0}
              else={
                <View
                  style={{
                    paddingVertical: 16,
                    paddingHorizontal: 12,
                    borderRadius: look().radius.lg,
                    borderWidth: 1,
                    borderColor: look().palette.hair,
                    alignItems: "center",
                    gap: 8,
                  }}
                >
                  <Text class="text-(length:--type-ui) leading-(--leading-ui) font-[530] text-foreground">
                    {t("accounts.empty_title")}
                  </Text>
                  <Text class="text-(length:--type-text-xsmall) leading-(--leading-text-xsmall) text-muted-foreground">
                    {t("accounts.empty_description")}
                  </Text>
                  <If when={st().keychainPresent}>
                    <SmeltButton
                      variant="secondary"
                      size="sm"
                      loading={busyAction() === "sync"}
                      disabled={anyBusy()}
                      label={t("accounts.sync_current")}
                      onPress={() => void handleSyncCurrent()}
                    />
                  </If>
                </View>
              }
            >
              <If
                when={filteredAccounts().length > 0}
                else={
                  <View style={{ paddingVertical: 12, alignItems: "center" }}>
                    <Text class="text-(length:--type-text-xsmall) leading-(--leading-text-xsmall) text-muted-foreground">
                      {t("accounts.empty_search")}
                    </Text>
                  </View>
                }
              >
                <View style={{ gap: 8 }}>
                  <Each of={filteredAccounts()} key={(a: AccountItem) => a.id}>
                    {(item: () => AccountItem) => (
                      <AccountCard
                        account={item}
                        disabled={anyBusy}
                        onSwitch={(acc) => void handleSwitch(acc)}
                        onResync={() => void handleSyncCurrent()}
                        onRename={(acc) => {
                          renameTarget.set(acc);
                          renameDraft.set(acc.display_name ?? "");
                        }}
                        onRemove={(acc) => removeTarget.set(acc)}
                      />
                    )}
                  </Each>
                </View>
              </If>
            </If>
          </SmeltSectionCell>

          {/* 3. 运行中 agy 会话的切号策略 */}
          <SmeltSectionCell divider style={{ paddingVertical: 12 }}>
            <SmeltSettingRow title={t("policy.title")} description={t("policy.description")}>
              <PolicyDropdown
                value={st().policy}
                disabled={anyBusy()}
                onSelect={(next) => void handlePolicyChange(next)}
              />
            </SmeltSettingRow>
          </SmeltSectionCell>
        </SmeltSection>
      </If>
    </SmeltPageScroll>

    {/* 重命名对话框 */}
      <SmeltDialog
        open={renameTarget() != null}
        accessibilityLabel={t("dialog.rename_title")}
        onOpenChange={({ open }: { open: boolean }) => {
          if (!open && busyAction() == null) renameTarget.set(null);
        }}
        class={`m-auto ${DIALOG_SURFACE_CLASS} p-5`}
        style={{ width: 400, gap: 14 }}
      >
        <If when={renameTarget() != null}>
          <View style={{ gap: 12, width: "100%" }}>
            <View style={{ gap: 4 }}>
              <Text class="text-(length:--type-ui) leading-(--leading-ui) font-[530] text-foreground">
                {t("dialog.rename_title")}
              </Text>
              <Text class="text-(length:--type-text-xsmall) leading-(--leading-text-xsmall) text-muted-foreground">
                {renameTarget()?.email ?? ""}
              </Text>
            </View>
            <SmeltInput
              autoFocus
              value={renameDraft()}
              placeholder={t("dialog.rename_placeholder")}
              onChange={({ value }) => renameDraft.set(value)}
              onSubmit={() => void handleConfirmRename()}
            />
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
              <SmeltButton
                variant="secondary"
                size="md"
                disabled={busyAction() != null}
                label={t("dialog.cancel")}
                onPress={() => renameTarget.set(null)}
              />
              <SmeltButton
                variant="primary"
                size="md"
                loading={busyAction() === "rename"}
                label={t("dialog.save")}
                onPress={() => void handleConfirmRename()}
              />
            </View>
          </View>
        </If>
      </SmeltDialog>

      {/* 移除账户确认框 */}
      <SmeltConfirmDialog
        open={removeTarget() != null}
        title={t("dialog.remove_title")}
        description={
          removeTarget()
            ? t("dialog.remove_description", { account: accountPrimaryLabel(removeTarget()) })
            : ""
        }
        confirmLabel={t("dialog.remove")}
        cancelLabel={t("dialog.cancel")}
        danger
        busy={busyAction() === "remove"}
        onConfirm={() => void handleConfirmRemove()}
        onCancel={() => removeTarget.set(null)}
      />

      {/* 策略为「每次询问」且存在空闲会话时的重启确认框 */}
      <SmeltConfirmDialog
        open={askRestartDialog() != null}
        title={t("dialog.ask_restart_title")}
        description={
          askRestartDialog()
            ? t("dialog.ask_restart_description", {
                account: askRestartDialog()!.accountLabel,
                count: askRestartDialog()!.idleIds.length,
              })
            : ""
        }
        confirmLabel={t("dialog.ask_restart_confirm")}
        cancelLabel={t("dialog.ask_restart_cancel")}
        busy={busyAction() === "restart"}
        onConfirm={() => void handleConfirmRestartIdle()}
        onCancel={() => askRestartDialog.set(null)}
      />
    </View>
  );
}

export default settings;
