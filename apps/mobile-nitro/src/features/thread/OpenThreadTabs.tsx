import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { environmentThreadShells, shownConnectionPhaseAtom } from "../../state/threads.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { chooseOption } from "../../ui/uikit.ts";
import { ThreadGroupIcon } from "../home/ThreadGroupEditSheet.tsx";
import { addThreadToNewGroup, joinThreadGroup } from "../home/threadGroupActions.ts";
import { Icon } from "../../ui/Icon.tsx";
import { unsentDraftKeysAtom } from "../../state/threadRun.ts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  THREAD_TAB_COMMANDS,
  THREAD_TAB_STATUS_TEXT,
  resolveThreadTabStatus,
  openThreadTabs as tabs,
  type OpenThreadTab,
} from "@t3tools/client-runtime/state/open-thread-tabs";
import { msg } from "gt-i18n";
import { useLayoutEffect, useSyncExternalStore } from "react";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import { AccessibilityTitle, Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useHardwareKeyboardCommand } from "../keyboard/hardwareKeyboardCommands.ts";

function TabStatus({ tab, active }: { tab: OpenThreadTab; active: boolean }) {
  const m = useMessages();
  const phase = useAtomValue(shownConnectionPhaseAtom(tab.environmentId));
  const hasDraft = useAtomValue(unsentDraftKeysAtom, (keys) => keys.includes(scopedThreadKey(tab)));
  const status = useAtomValue(environmentThreadShells.threadShellAtom(tab), (thread) =>
    resolveThreadTabStatus(thread, active, phase),
  );
  const theme = useTheme();
  const color = status === "failed" ? theme.danger : status === "done" ? theme.done : theme.working;
  return (
    <View layout={{ width: 30, flexShrink: 0, flexDirection: "row", alignItems: "center", gap: 2 }}>
      {status ? (
        <>
          <AccessibilityTitle title={m(THREAD_TAB_STATUS_TEXT[status])} />
          {status === "approval" || status === "limited" || status === "offline" ? (
            <Icon
              name={
                status === "approval"
                  ? "exclamationmark.shield.fill"
                  : status === "limited"
                    ? "pause"
                    : "wifi.slash"
              }
              size={13}
              color={status === "offline" ? theme.muted : theme.warningForeground}
            />
          ) : (
            <View layout={{ width: 6, height: 6 }} style={{ background: color, cornerRadius: 3 }} />
          )}
          {status === "input" ? (
            <Text fontSize={12} color={color}>
              ?
            </Text>
          ) : null}
        </>
      ) : null}
      {hasDraft ? (
        <>
          <AccessibilityTitle title={m(msg("Draft"))} />
          <Icon name="pencil" size={12} color={theme.warningForeground} />
        </>
      ) : null}
    </View>
  );
}

export function OpenThreadTabs({
  current,
  select,
}: {
  current: OpenThreadTab;
  select: (tab: OpenThreadTab) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { environmentId, threadId, title } = current;
  const list = useSyncExternalStore(tabs.subscribe, tabs.getSnapshot);
  useHardwareKeyboardCommand(list.length > 1 ? THREAD_TAB_COMMANDS : [], (command) => {
    const next =
      command === "closeThreadTab"
        ? tabs.close(current, { keepLast: true })
        : tabs.adjacent(current, command === "previousThreadTab" ? -1 : 1);
    if (next) select(next);
  });
  // Track the focused native detail route.
  useLayoutEffect(() => {
    tabs.open({ environmentId, threadId, title });
  }, [environmentId, threadId, title]);
  const thread = useAtomValue(environmentThreadShells.quietThreadShellAtom(current));
  const enabled = useAtomValue(serverEnvironment.threadGroupsEnabledAtom(environmentId));
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const group = thread?.group;
  const showGroup = thread && enabled && (group || canOperate);
  if (list.length < 2 && !showGroup) return null;
  const action = group
    ? m(msg({ context: "submenu, moves a thread into another thread group" })`Move to group`)
    : m(msg({ context: "submenu, adds a thread to a thread group" })`Add to group`);
  const chooseGroup = async () => {
    if (!thread || !canOperate) return;
    const groups = appAtomRegistry
      .get(environmentThreadShells.listedThreadGroupsAtom)
      .filter((g) => g.id !== group?.id);
    const index = await chooseOption(action, [
      { title: m(msg("New group…")), selected: false },
      ...groups.map((g) => ({ title: g.name, selected: false })),
    ]);
    if (index === 0) return addThreadToNewGroup(thread);
    const target = groups[index - 1];
    if (target) joinThreadGroup(thread, target);
  };
  return (
    <View layout={{ flexDirection: "row", height: 44, alignItems: "center" }}>
      {list.length > 1 ? (
        <View layout={{ flex: 1 }}>
          <ScrollView layout={{ flex: undefined, flexDirection: "row", height: 44 }}>
            <ScrollViewContent
              layout={{ flexDirection: "row", gap: 4, paddingLeft: 8, paddingRight: 8 }}
            >
              {list.map((tab) => {
                const active = scopedThreadKey(tab) === scopedThreadKey(current);
                return (
                  <View
                    key={scopedThreadKey(tab)}
                    layout={{ flexDirection: "row" }}
                    style={{
                      background: active ? theme.subtle : theme.screenClear,
                      cornerRadius: 8,
                    }}
                  >
                    <Pressable
                      layout={{
                        maxWidth: 180,
                        paddingLeft: 12,
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 4,
                      }}
                      onPress={() => select(tab)}
                      onLongPress={() => tabs.move(tab, list[0]!)}
                    >
                      <Text
                        layout={{ flexShrink: 1 }}
                        fontSize={13}
                        color={active ? theme.foreground : theme.muted}
                        numberOfLines={1}
                      >
                        {tab.title}
                      </Text>
                      <TabStatus tab={tab} active={active} />
                    </Pressable>
                    <Pressable
                      accessibilityTitle={`${m(msg("Close"))} ${tab.title}`}
                      layout={{
                        width: 44,
                        height: 44,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                      onPress={() => {
                        const next = tabs.close(tab);
                        if (active && next) select(next);
                      }}
                    >
                      <Text fontSize={16} color={theme.muted}>
                        ×
                      </Text>
                    </Pressable>
                  </View>
                );
              })}
            </ScrollViewContent>
          </ScrollView>
        </View>
      ) : null}
      {showGroup ? (
        <Pressable
          accessibilityTitle={group?.name ?? action}
          disabled={!canOperate}
          onPress={() => void chooseGroup()}
          layout={{
            maxWidth: 160,
            minWidth: 44,
            height: 44,
            paddingHorizontal: 10,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: 5,
          }}
        >
          {group?.icon ? <ThreadGroupIcon icon={group.icon} size={16} /> : null}
          <Text
            fontSize={group ? 13 : 20}
            color={theme.muted}
            numberOfLines={1}
            layout={{ flexShrink: 1 }}
          >
            {group?.name ?? "+"}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
