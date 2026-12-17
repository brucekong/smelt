// 对话输入框右下角的 Antigravity 账户快捷切换入口：
// 仅经命令与事件与 `smelt.antigravity-accounts` 协作；该插件不存在或未启用时自动隐藏，零硬耦合。

import { cleanup, computed, effect, signal, Text, View } from "nsh";
import {
  onEvent,
  run,
  SmeltIcon,
  SmeltMenu,
  SmeltMenuItem,
  SmeltMenuLabel,
  SmeltMenuSeparator,
  SmeltTooltip,
  theme,
} from "smelt/sdk";
import { ct } from "./i18n.ts";

const SETTINGS_VIEW = "smelt.antigravity-accounts/settings";
const GET_STATE_CMD = "smelt.antigravity-accounts/get-state";
const SELECT_CMD = "smelt.antigravity-accounts/select";
const SYNC_CMD = "smelt.antigravity-accounts/sync";
const CHANGED_EVENT = "smelt.antigravity-accounts/changed";

interface AccountEntry {
  id: string;
  email: string;
  display_name: string | null;
  isCurrent: boolean;
}

interface AccountState {
  supported: boolean;
  policy: string;
  keychainPresent: boolean;
  activeAccountId: string | null;
  selectedAccountId: string | null;
  hasUnsavedLogin: boolean;
  accounts: AccountEntry[];
}

function shortLabel(account: AccountEntry | null | undefined): string {
  if (!account) return ct("antigravity_account.google");
  const name = typeof account.display_name === "string" ? account.display_name.trim() : "";
  if (name) return name;
  const email = String(account.email ?? "");
  const at = email.indexOf("@");
  return at > 0 ? email.slice(0, at) : email || ct("antigravity_account.google");
}

function fullLabel(account: AccountEntry): string {
  const name = typeof account.display_name === "string" ? account.display_name.trim() : "";
  if (name && name !== account.email) {
    return `${name} (${account.email})`;
  }
  return account.email;
}

export function AntigravityAccountChip(props: {
  agentId: () => string;
  machine: () => string | null;
  sessionId: () => string;
  turnActive: () => boolean;
  onForceRestart: () => void;
}) {
  const look = theme;
  const isAntigravity = computed(() => props.agentId() === "antigravity");
  const state = signal<AccountState | null>(null);
  const available = signal(false);
  const open = signal(false);
  const busy = signal(false);
  const needsRestart = signal(false);

  const loadState = async (refresh = false) => {
    if (!isAntigravity()) return;
    try {
      const next = (await run(GET_STATE_CMD, {
        machine: props.machine() ?? null,
        refresh,
      })) as AccountState | null;
      if (next && typeof next === "object") {
        state.set(next);
        available.set(Boolean(next.supported));
      }
    } catch {
      available.set(false);
    }
  };

  effect(() => {
    const active = isAntigravity();
    void props.machine();
    needsRestart.set(false);
    if (active) {
      void loadState(false);
    }
  });

  const unsub = onEvent(
    (ev: any) => {
      if (ev?.type !== CHANGED_EVENT) return;
      const evMachine = typeof ev?.payload?.machine === "string" && ev.payload.machine ? ev.payload.machine : null;
      const curMachine = props.machine() ?? null;
      if (evMachine !== curMachine) return;
      const next = ev?.payload?.state as AccountState | null;
      if (next && typeof next === "object") {
        state.set(next);
        available.set(Boolean(next.supported));
      }
    },
    [CHANGED_EVENT],
  );
  cleanup(() => unsub());

  const activeAccount = computed(() => {
    const st = state();
    if (!st) return null;
    return st.accounts.find((a) => a.isCurrent) ?? st.accounts.find((a) => a.id === st.activeAccountId) ?? null;
  });

  const chipText = computed(() => shortLabel(activeAccount()));

  const tooltipText = computed(() => {
    const acc = activeAccount();
    if (acc) {
      return ct("antigravity_account.tooltip_active", { account: acc.email });
    }
    return ct("antigravity_account.tooltip_default");
  });

  const handleSelect = async (accountId: string) => {
    if (busy()) return;
    busy.set(true);
    try {
      const res = await run(SELECT_CMD, {
        machine: props.machine() ?? null,
        accountId,
      });
      if (res?.state) {
        state.set(res.state);
      }
      const sid = props.sessionId();
      const restarted = Array.isArray(res?.restartedIds) && res.restartedIds.includes(sid);
      const stillNeedsRestart =
        !restarted &&
        ((Array.isArray(res?.busyIds) && res.busyIds.includes(sid)) ||
          (Array.isArray(res?.pendingRestartIds) && res.pendingRestartIds.includes(sid)) ||
          state()?.policy === "keep_running");
      needsRestart.set(Boolean(stillNeedsRestart));
    } catch (err) {
      console.error("[conversation] 切换 Antigravity 账户失败：", err);
    } finally {
      busy.set(false);
    }
  };

  const handleSync = async () => {
    if (busy()) return;
    busy.set(true);
    try {
      const res = await run(SYNC_CMD, { machine: props.machine() ?? null });
      if (res?.state) {
        state.set(res.state);
      }
    } catch (err) {
      console.error("[conversation] 导入当前 agy 登录失败：", err);
    } finally {
      busy.set(false);
    }
  };

  const openSettings = () => {
    void run("smelt.app/open-view", { view: SETTINGS_VIEW }).catch(() => {});
  };

  return (
    <If when={isAntigravity() && available()}>
      <SmeltMenu
        placement="top"
        align="end"
        popupStyle={{ minWidth: 244 }}
        onOpenChange={({ open: next }: { open: boolean }) => {
          const isOpen = Boolean(next);
          open.set(isOpen);
          if (isOpen) {
            void loadState(true);
          }
        }}
        trigger={
          <View
            role="button"
            accessibilityLabel={tooltipText()}
            tooltip={
              <SmeltTooltip>
                <Text class="text-(length:--type-text-xsmall) leading-(--leading-text-xsmall) text-foreground">
                  {tooltipText()}
                </Text>
              </SmeltTooltip>
            }
            style={{
              height: 24,
              paddingLeft: 7,
              paddingRight: 6,
              gap: 5,
              borderRadius: look().radius.md,
              flexDirection: "row",
              alignItems: "center",
              backgroundColor: open() ? look().palette.soft_hover : "transparent",
              maxWidth: 168,
              cursor: "default",
            }}
            hoverStyle={{ backgroundColor: look().palette.row_hover }}
          >
            <SmeltIcon
              path={busy() ? "icons/loader.svg" : "icons/agent-antigravity.svg"}
              size={12}
              color={needsRestart() ? look().palette.warn : look().palette.muted}
            />
            <Text
              class="text-(length:--type-text-xsmall) leading-(--leading-text-xsmall)"
              style={{
                color: needsRestart() ? look().palette.warn : look().palette.muted,
                numberOfLines: 1,
                flexShrink: 1,
              }}
            >
              {chipText()}
            </Text>
            <SmeltIcon path="icons/chevron-down.svg" size={11} color={look().palette.faint} />
          </View>
        }
      >
        <SmeltMenuLabel label={ct("antigravity_account.menu_title")} />

        <If when={(state()?.accounts?.length ?? 0) > 0}>
          <Each of={state()?.accounts ?? []} key={(a: AccountEntry) => a.id}>
            {(item: () => AccountEntry) => (
              <SmeltMenuItem
                label={fullLabel(item())}
                checked={item().isCurrent}
                disabled={busy()}
                onSelect={() => {
                  if (!item().isCurrent) {
                    void handleSelect(item().id);
                  }
                }}
              />
            )}
          </Each>
        </If>

        <If when={Boolean(state()?.hasUnsavedLogin)}>
          <SmeltMenuItem
            label={ct("antigravity_account.import_current")}
            icon="icons/refresh.svg"
            disabled={busy()}
            onSelect={() => void handleSync()}
          />
        </If>

        <If when={needsRestart() && !props.turnActive()}>
          <SmeltMenuSeparator />
          <SmeltMenuItem
            label={ct("antigravity_account.restart_to_apply")}
            icon="icons/refresh.svg"
            onSelect={() => {
              needsRestart.set(false);
              props.onForceRestart();
            }}
          />
        </If>

        <SmeltMenuSeparator />
        <SmeltMenuItem
          label={ct("antigravity_account.settings")}
          icon="icons/sliders-horizontal.svg"
          onSelect={openSettings}
        />
      </SmeltMenu>
    </If>
  );
}
