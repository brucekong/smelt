// 输入框正上方的项目共享常驻链接 / 置顶信息栏：
// 仅在当前项目有置顶链接或原文时显示；点击短标签直接打开对应地址，右键可复制或移除，也可展开查看置顶原文或手动添加。
import { computed, signal, Text, View } from "nsh";
import { Menu } from "nsh/base";
import {
  clipboardWrite,
  openUrl,
  SmeltButton,
  SmeltIcon,
  SmeltInput,
  SmeltRow,
  SmeltTooltip,
  theme,
} from "smelt/sdk";
import { ct } from "./i18n.ts";
import {
  addCustomProjectLink,
  clearProjectPins,
  type PinnedLink,
  projectPinState,
  removePinnedLink,
  removePinnedNote,
} from "./pinned_links.ts";

export function PinnedLinksBar(props: { projectKey: () => string | null }) {
  const look = theme;
  const notesExpanded = signal(false);
  const addingOpen = signal(false);
  const draftLabel = signal("");
  const draftUrl = signal("");

  const state = computed(() => projectPinState(props.projectKey()));
  const hasAny = computed(() => state().links.length > 0 || state().notes.length > 0);

  const openLinkMenu = (e: any, link: PinnedLink) => {
    const key = props.projectKey();
    if (!key) return;
    const at = e?.pagePosition ? { x: e.pagePosition.x, y: e.pagePosition.y } : undefined;
    void Menu.popup(
      [
        {
          label: ct("pins.open_browser"),
          onSelect: () => {
            void openUrl(link.url).catch(() => {});
          },
        },
        {
          label: ct("pins.copy_url"),
          onSelect: () => {
            void clipboardWrite(link.url).catch(() => {});
          },
        },
        { type: "separator" },
        {
          label: ct("pins.remove_link"),
          onSelect: () => {
            void removePinnedLink(key, link.link_id);
          },
        },
      ],
      at,
    );
  };

  const submitAdd = () => {
    const key = props.projectKey();
    const url = draftUrl().trim();
    if (!key || !url) return;
    const label = draftLabel().trim();
    draftLabel.set("");
    draftUrl.set("");
    addingOpen.set(false);
    void addCustomProjectLink(key, label, url);
  };

  return (
    <If when={hasAny()}>
      <View style={{ width: "100%", alignItems: "center", paddingHorizontal: 16, paddingBottom: 6 }}>
        <View
          class="w-full px-3 py-1.5 rounded-xl bg-soft border border-border gap-1.5"
          style={{ maxWidth: 768 }}
        >
          {/* 主栏：Pin 图标 + 可点击链接胶囊 + 展开/添加/清空按钮 */}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <View style={{ paddingTop: 1, flexShrink: 0 }}>
              <SmeltIcon path="icons/pin.svg" size={12} color={look().palette.muted} />
            </View>
            <View
              style={{
                flex: 1,
                minWidth: 0,
                flexDirection: "row",
                flexWrap: "wrap",
                alignItems: "center",
                gap: 5,
              }}
            >
              <Each of={state().links} key={(l) => l.link_id}>
                {(link) => (
                  <View
                    class="rounded-md bg-background border border-border overflow-hidden"
                    tooltip={
                      <SmeltTooltip>
                        <Text class="text-xs text-foreground">{link().url}</Text>
                      </SmeltTooltip>
                    }
                    onContextMenu={(e: any) => openLinkMenu(e, link())}
                  >
                    <SmeltRow
                      rounded={false}
                      onPress={() => {
                        void openUrl(link().url).catch(() => {});
                      }}
                      style={{
                        paddingHorizontal: 7,
                        paddingVertical: 2,
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 4,
                        cursor: "pointer",
                      }}
                    >
                      <SmeltIcon path="icons/external-link.svg" size={11} color={look().palette.link} />
                      <Text
                        class="text-(length:--type-text-xsmall) text-foreground"
                        style={{ numberOfLines: 1, color: look().palette.text }}
                      >
                        {link().label}
                      </Text>
                    </SmeltRow>
                  </View>
                )}
              </Each>
              <If when={state().links.length === 0 && state().notes.length > 0}>
                <SmeltButton
                  variant="quiet"
                  size="xs"
                  label={ct("pins.view_notes", { count: state().notes.length })}
                  onPress={() => notesExpanded.set(!notesExpanded())}
                />
              </If>
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 2, flexShrink: 0 }}>
              <SmeltButton
                variant="quiet"
                size="xs"
                icon="icons/plus.svg"
                tooltip={ct("pins.add")}
                onPress={() => addingOpen.set(!addingOpen())}
              />
              <If when={state().notes.length > 0}>
                <SmeltButton
                  variant="quiet"
                  size="xs"
                  icon={notesExpanded() ? "icons/chevron-down.svg" : "icons/chevron-up.svg"}
                  tooltip={ct("pins.toggle_notes")}
                  onPress={() => notesExpanded.set(!notesExpanded())}
                />
              </If>
              <SmeltButton
                variant="dismiss"
                size="xs"
                icon="icons/close.svg"
                tooltip={ct("pins.clear")}
                onPress={() => {
                  const key = props.projectKey();
                  if (key) {
                    notesExpanded.set(false);
                    addingOpen.set(false);
                    void clearProjectPins(key);
                  }
                }}
              />
            </View>
          </View>

          {/* 手动添加链接行 */}
          <If when={addingOpen()}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingTop: 2 }}>
              <SmeltInput
                value={draftLabel()}
                placeholder={ct("pins.label_placeholder")}
                onChange={(e: any) => draftLabel.set(e.value ?? "")}
                style={{ width: 130 }}
              />
              <SmeltInput
                value={draftUrl()}
                placeholder="https://localhost:8080"
                onChange={(e: any) => draftUrl.set(e.value ?? "")}
                onSubmit={submitAdd}
                style={{ flex: 1, minWidth: 0 }}
              />
              <SmeltButton
                variant="primary"
                size="xs"
                label={ct("pins.confirm_add")}
                disabled={!draftUrl().trim()}
                onPress={submitAdd}
              />
            </View>
          </If>

          {/* 展开查看置顶的完整原始信息 */}
          <If when={notesExpanded() && state().notes.length > 0}>
            <View style={{ gap: 6, paddingTop: 4, maxHeight: 180 }}>
              <Each of={state().notes} key={(n) => n.note_id}>
                {(note) => (
                  <View class="px-2.5 py-2 rounded-lg bg-background border border-border gap-1">
                    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
                      <Text
                        selectable
                        class="flex-1 text-(length:--type-text-xsmall) text-foreground"
                        style={{ minWidth: 0, color: look().palette.text }}
                      >
                        {note().source_text}
                      </Text>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 2, flexShrink: 0 }}>
                        <SmeltButton
                          variant="quiet"
                          size="xs"
                          icon="icons/copy.svg"
                          tooltip={ct("action.copy")}
                          onPress={() => {
                            void clipboardWrite(note().source_text).catch(() => {});
                          }}
                        />
                        <SmeltButton
                          variant="dismiss"
                          size="xs"
                          icon="icons/pin-off.svg"
                          tooltip={ct("action.unpin_project")}
                          onPress={() => {
                            const key = props.projectKey();
                            if (key) void removePinnedNote(key, note().note_id);
                          }}
                        />
                      </View>
                    </View>
                  </View>
                )}
              </Each>
            </View>
          </If>
        </View>
      </View>
    </If>
  );
}
