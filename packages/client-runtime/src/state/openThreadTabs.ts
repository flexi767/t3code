import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { scopedThreadKey } from "../environment/scoped.ts";

export const THREAD_TAB_COMMANDS = [
  "closeThreadTab",
  "previousThreadTab",
  "nextThreadTab",
] as const;
export type ThreadTabCommand = (typeof THREAD_TAB_COMMANDS)[number];

export type OpenThreadTab = ScopedThreadRef & { readonly title: string };

// Tabs hold references only. Changing their order or closing one never mutates a thread.
export function createOpenThreadTabs(initial: readonly OpenThreadTab[] = []) {
  let tabs = initial;
  const listeners = new Set<() => void>();
  const indexOf = (ref: ScopedThreadRef) =>
    tabs.findIndex((tab) => scopedThreadKey(tab) === scopedThreadKey(ref));
  const publish = (next: readonly OpenThreadTab[]) => {
    tabs = next;
    for (const listener of listeners) listener();
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => tabs,
    adjacent(ref: ScopedThreadRef, direction: -1 | 1) {
      const index = indexOf(ref);
      if (index < 0 || tabs.length < 2) return;
      return tabs[(index + direction + tabs.length) % tabs.length];
    },
    open(tab: OpenThreadTab) {
      const index = indexOf(tab);
      if (index < 0) publish([...tabs, tab]);
      else if (tabs[index]?.title !== tab.title) {
        const next = [...tabs];
        next[index] = tab;
        publish(next);
      }
    },
    close(ref: ScopedThreadRef, { keepLast = false } = {}) {
      if (keepLast && tabs.length < 2) return;
      const index = indexOf(ref);
      if (index < 0) return;
      const next = [...tabs];
      next.splice(index, 1);
      publish(next);
      return tabs[index] ?? tabs[index - 1];
    },
    move(ref: ScopedThreadRef, target: ScopedThreadRef) {
      const from = indexOf(ref);
      const to = indexOf(target);
      if (from < 0 || to < 0 || from === to) return;
      const next = [...tabs];
      next.splice(from, 1);
      next.splice(to, 0, tabs[from]!);
      publish(next);
    },
  };
}

export const openThreadTabs = createOpenThreadTabs();
