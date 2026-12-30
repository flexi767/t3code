import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  openThreadTabs as tabs,
  type OpenThreadTab,
} from "@t3tools/client-runtime/state/open-thread-tabs";
import { useIsFocused } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { useLayoutEffect, useSyncExternalStore } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { AppText } from "../../components/ui/AppText";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";

export function OpenThreadTabs({ current }: { current: OpenThreadTab }) {
  const gt = useGT();
  const focused = useIsFocused();
  const selectDetail = useSelectWorkspaceDetail();
  const select = ({ environmentId, threadId }: OpenThreadTab) =>
    selectDetail({ name: "Thread", params: { environmentId, threadId } });
  const { environmentId, threadId, title } = current;
  const list = useSyncExternalStore(tabs.subscribe, tabs.getSnapshot);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- only the focused route opens a tab
  useLayoutEffect(() => {
    if (focused) tabs.open({ environmentId, threadId, title });
  }, [focused, environmentId, threadId, title]);
  if (list.length < 2) return null;
  return (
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
              className="max-w-44 justify-center pl-3"
              onPress={() => select(tab)}
              onLongPress={() => tabs.move(tab, list[0]!)}
            >
              <AppText textRole="footnote" numberOfLines={1}>
                {tab.title}
              </AppText>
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
  );
}
