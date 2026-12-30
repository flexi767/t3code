import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  openThreadTabs as tabs,
  type OpenThreadTab,
} from "@t3tools/client-runtime/state/open-thread-tabs";
import { msg } from "gt-i18n";
import { useLayoutEffect, useSyncExternalStore } from "react";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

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
  // Track the focused native detail route.
  useLayoutEffect(() => {
    tabs.open({ environmentId, threadId, title });
  }, [environmentId, threadId, title]);
  if (list.length < 2) return null;
  return (
    <ScrollView layout={{ flex: undefined, flexDirection: "row", height: 44 }}>
      <ScrollViewContent layout={{ flexDirection: "row", gap: 4, paddingLeft: 8, paddingRight: 8 }}>
        {list.map((tab) => {
          const active = scopedThreadKey(tab) === scopedThreadKey(current);
          return (
            <View
              key={scopedThreadKey(tab)}
              layout={{ flexDirection: "row" }}
              style={{ background: active ? theme.subtle : theme.screenClear, cornerRadius: 8 }}
            >
              <Pressable
                layout={{ maxWidth: 180, paddingLeft: 12, justifyContent: "center" }}
                onPress={() => select(tab)}
                onLongPress={() => tabs.move(tab, list[0]!)}
              >
                <Text
                  fontSize={13}
                  color={active ? theme.foreground : theme.muted}
                  numberOfLines={1}
                >
                  {tab.title}
                </Text>
              </Pressable>
              <Pressable
                accessibilityTitle={`${m(msg("Close"))} ${tab.title}`}
                layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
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
  );
}
