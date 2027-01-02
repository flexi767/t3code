import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadShells, shownConnectionPhaseAtom } from "../../state/threads";
import { appAtomRegistry } from "../../state/atom-registry";
import * as Dialog from "../../components/ui/Dialog";
import { ThreadGroupIcon } from "./ThreadGroupEditSheet";
import { addThreadToNewGroup, joinThreadGroup } from "./threadGroupActions";
import { SymbolView } from "../../components/ui/AppSymbol";
import { unsentComposerDraftKeysAtom } from "../../state/use-composer-drafts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  THREAD_TAB_COMMANDS,
  THREAD_TAB_STATUS_TEXT,
  resolveThreadTabStatus,
  openThreadTabs as tabs,
  type OpenThreadTab,
} from "@t3tools/client-runtime/state/open-thread-tabs";
import { useIsFocused } from "@react-navigation/native";
import { msg, useGT, useMessages } from "gt-react-native";
import { useLayoutEffect, useSyncExternalStore } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { AppText } from "../../components/ui/AppText";
import { useHardwareKeyboardCommand } from "../keyboard/hardwareKeyboardCommands";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";

function TabStatus({ tab, active }: { tab: OpenThreadTab; active: boolean }) {
  const m = useMessages();
  const phase = useAtomValue(shownConnectionPhaseAtom(tab.environmentId));
  const hasDraft = useAtomValue(unsentComposerDraftKeysAtom, (keys) =>
    keys.includes(scopedThreadKey(tab)),
  );
  const status = useAtomValue(environmentThreadShells.threadShellAtom(tab), (thread) =>
    resolveThreadTabStatus(thread, active, phase),
  );
  return (
    <View className="w-8 shrink-0 flex-row items-center gap-0.5">
      {status === "approval" || status === "limited" || status === "offline" ? (
        <SymbolView
          name={
            status === "approval"
              ? "exclamationmark.shield.fill"
              : status === "limited"
                ? "pause.fill"
                : "wifi.slash"
          }
          size={13}
          accessibilityLabel={m(THREAD_TAB_STATUS_TEXT[status])}
          tintColorClassName={
            status === "offline" ? "accent-foreground-muted" : "accent-warning-foreground"
          }
        />
      ) : status ? (
        <AppText
          accessibilityLabel={m(THREAD_TAB_STATUS_TEXT[status])}
          className={
            status === "failed"
              ? "text-danger-foreground"
              : status === "done"
                ? "text-adaptive-emerald-700-300"
                : "text-adaptive-sky-600-400"
          }
          textRole="footnote"
          numberOfLines={1}
        >
          {status === "input" ? "•?" : "•"}
        </AppText>
      ) : null}
      {hasDraft ? (
        <SymbolView
          name="pencil"
          size={12}
          accessibilityLabel={m(msg("Draft"))}
          tintColorClassName="accent-warning-foreground"
        />
      ) : null}
    </View>
  );
}

export function OpenThreadTabs({ current }: { current: OpenThreadTab }) {
  const gt = useGT();
  const m = useMessages();
  const focused = useIsFocused();
  const selectDetail = useSelectWorkspaceDetail();
  const select = ({ environmentId, threadId }: OpenThreadTab) =>
    selectDetail({ name: "Thread", params: { environmentId, threadId } });
  const { environmentId, threadId, title } = current;
  const list = useSyncExternalStore(tabs.subscribe, tabs.getSnapshot);
  useHardwareKeyboardCommand(focused && list.length > 1 ? THREAD_TAB_COMMANDS : [], (command) => {
    const next =
      command === "closeThreadTab"
        ? tabs.close(current, { keepLast: true })
        : tabs.adjacent(current, command === "previousThreadTab" ? -1 : 1);
    if (next) select(next);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- only the focused route opens a tab
  useLayoutEffect(() => {
    if (focused) tabs.open({ environmentId, threadId, title });
  }, [focused, environmentId, threadId, title]);
  const thread = useAtomValue(environmentThreadShells.quietThreadShellAtom(current));
  const enabled = useAtomValue(serverEnvironment.threadGroupsEnabledAtom(environmentId));
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const group = thread?.group;
  const showGroup = thread && enabled && (group || canOperate);
  if (list.length < 2 && !showGroup) return null;
  const action = group
    ? gt({ context: "submenu, moves a thread into another thread group" })`Move to group`
    : gt({ context: "submenu, adds a thread to a thread group" })`Add to group`;
  const chooseGroup = () => {
    if (!thread || !canOperate) return;
    const groups = appAtomRegistry
      .get(environmentThreadShells.listedThreadGroupsAtom)
      .filter((g) => g.id !== group?.id);
    void Dialog.choose(action, [
      { text: gt`New group…`, onPress: () => addThreadToNewGroup(thread, m) },
      ...groups.map((g) => ({ text: g.name, onPress: () => joinThreadGroup(thread, g.id, m) })),
    ]);
  };
  return (
    <View className="flex-row items-center">
      {list.length > 1 ? (
        <View className="flex-1">
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={{ flexGrow: 0 }}
            contentContainerStyle={{ paddingHorizontal: 8, gap: 4 }}
          >
            {list.map((tab) => {
              const active = scopedThreadKey(tab) === scopedThreadKey(current);
              return (
                <View
                  key={scopedThreadKey(tab)}
                  className={active ? "flex-row rounded-lg bg-foreground/10" : "flex-row"}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    className="max-w-44 flex-row items-center gap-1 pl-3"
                    onPress={() => select(tab)}
                    onLongPress={() => tabs.move(tab, list[0]!)}
                  >
                    <AppText textRole="footnote" numberOfLines={1} className="shrink">
                      {tab.title}
                    </AppText>
                    <TabStatus tab={tab} active={active} />
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`${gt`Close`} ${tab.title}`}
                    className="size-11 items-center justify-center"
                    onPress={() => {
                      const next = tabs.close(tab);
                      if (active && next) select(next);
                    }}
                  >
                    <AppText textRole="body">×</AppText>
                  </Pressable>
                </View>
              );
            })}
          </ScrollView>
        </View>
      ) : null}
      {showGroup ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={group?.name ?? action}
          disabled={!canOperate}
          onPress={chooseGroup}
          className="h-11 min-w-11 max-w-40 flex-row items-center justify-center gap-1 px-2"
        >
          {group?.icon ? <ThreadGroupIcon icon={group.icon} size={16} /> : null}
          <AppText textRole={group ? "footnote" : "body"} numberOfLines={1} className="shrink">
            {group?.name ?? "+"}
          </AppText>
        </Pressable>
      ) : null}
    </View>
  );
}
