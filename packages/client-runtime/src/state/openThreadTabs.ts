import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { normalizeSearchText, scoreQueryMatch } from "@t3tools/shared/searchRanking";
import { msg } from "gt-i18n";
import type { EnvironmentThreadShell } from "./models.ts";
import { THREAD_STATUS_TEXT } from "./threadActivityAnnouncement.ts";
import { isThreadWorking } from "./threadInbox.ts";
import { hasUnseenCompletion, resolveThreadRequest } from "./threadStatus.ts";
import { scopedThreadKey } from "../environment/scoped.ts";

export const THREAD_TAB_COMMANDS = [
  "closeThreadTab",
  "previousThreadTab",
  "nextThreadTab",
] as const;
export type ThreadTabCommand = (typeof THREAD_TAB_COMMANDS)[number];

export type OpenThreadTab = ScopedThreadRef & { readonly title: string };

export const THREAD_TAB_STATUS_TEXT = {
  ...THREAD_STATUS_TEXT,
  limited: msg("Usage limit reached"),
  offline: msg({ context: "connection status" })`Offline`,
};

export function resolveThreadTabStatus(
  thread: EnvironmentThreadShell | null,
  active: boolean,
  connection: EnvironmentThreadShell["connectionPhase"] = thread?.connectionPhase,
  localLastVisitedAt?: string,
) {
  // A disconnected host can still have a cached shell claiming a run is working.
  if (
    connection === "offline" ||
    connection === "reconnecting" ||
    connection === "error" ||
    connection === "unsupported"
  ) {
    return "offline";
  }
  if (!thread) return null;
  const request = resolveThreadRequest(thread);
  if (request === "input" || request === "approval") return request;
  if (isThreadWorking(thread)) return "working";
  if (thread.runtime?.status === "failed" || thread.latestRun?.status === "failed") {
    return thread.runtime?.lastErrorClass === "usage_limit" ? "limited" : "failed";
  }
  if (
    active ||
    thread.latestRun?.status !== "completed" ||
    thread.source.latestRunPermissionDenied ||
    request
  ) {
    return null;
  }
  const { latestRun, source, lastVisitedAt = localLastVisitedAt } = thread;
  return hasUnseenCompletion({ latestRun, source, lastVisitedAt }) ? "done" : null;
}

export function searchOpenThreadTabs<T extends { readonly title: string }>(
  tabs: readonly T[],
  input: string,
) {
  const query = normalizeSearchText(input);
  if (!query) return tabs;
  return tabs
    .flatMap((tab) => {
      const score = scoreQueryMatch({
        value: normalizeSearchText(tab.title),
        query,
        exactBase: 0,
        prefixBase: 100,
        boundaryBase: 200,
        includesBase: 1000,
        fuzzyBase: 4000,
      });
      return score === null ? [] : [{ tab, score }];
    })
    .sort((a, b) => a.score - b.score)
    .map(({ tab }) => tab);
}

export function openTabPaletteItems(
  tabs: readonly OpenThreadTab[],
  titleFor: (tab: OpenThreadTab) => string | undefined,
  select: (tab: OpenThreadTab) => void,
) {
  return tabs.map((tab) => ({
    key: scopedThreadKey(tab),
    kind: "thread" as const,
    title: titleFor(tab) || tab.title,
    searchTerms: [],
    run: () => select(tab),
  }));
}

export function numberedTabResult<T>(results: readonly T[], key: string) {
  return /^[1-9]$/.test(key) ? results[Number(key) - 1] : undefined;
}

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
