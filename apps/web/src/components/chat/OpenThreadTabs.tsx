import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  createOpenThreadTabs,
  type OpenThreadTab,
} from "@t3tools/client-runtime/state/open-thread-tabs";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { XIcon } from "lucide-react";
import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { environmentThreadShells } from "~/state/threads";
import { buildThreadRouteParams } from "~/threadRoutes";

const storageKey = "t3:open-thread-tabs:v1";
function restoreTabs() {
  try {
    const keys: unknown = JSON.parse(window.sessionStorage.getItem(storageKey) ?? "[]");
    if (Array.isArray(keys))
      return [...new Set(keys)].flatMap((key) => {
        const ref = typeof key === "string" && parseScopedThreadKey(key);
        return ref ? [{ ...ref, title: "" }] : [];
      });
  } catch {
    // Storage can be disabled. Tabs still work for the life of this window.
  }
  return [];
}
const tabs = createOpenThreadTabs(restoreTabs());
tabs.subscribe(() => {
  try {
    window.sessionStorage.setItem(
      storageKey,
      JSON.stringify(tabs.getSnapshot().map(scopedThreadKey)),
    );
  } catch {
    // Keep using the in-memory tabs when storage is unavailable.
  }
});

let draggedTab: OpenThreadTab | null = null;
export function draggingThreadTab() {
  return draggedTab;
}

export function OpenThreadTabs({ current }: { current: OpenThreadTab }) {
  const { environmentId, threadId, title } = current;
  const list = useSyncExternalStore(tabs.subscribe, tabs.getSnapshot);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- track committed main-chat routes in the window's tab list
  useLayoutEffect(() => {
    tabs.open({ environmentId, threadId, title });
  }, [environmentId, threadId, title]);
  if (list.length < 2) return null;
  return (
    <div className="flex shrink-0 gap-1 overflow-x-auto border-b border-border/60 px-2 py-1 [scrollbar-width:none] [-webkit-app-region:no-drag]">
      {list.map((tab) => (
        <ThreadTab
          key={scopedThreadKey(tab)}
          tab={tab}
          active={scopedThreadKey(tab) === scopedThreadKey(current)}
        />
      ))}
    </div>
  );
}

function ThreadTab({ tab, active }: { tab: OpenThreadTab; active: boolean }) {
  const gt = useGT();
  const navigate = useNavigate();
  const shell = useAtomValue(environmentThreadShells.quietThreadShellAtom(tab));
  const label = shell?.title || tab.title || gt`Thread`;
  const button = useRef<HTMLButtonElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep the current tab visible in the horizontal scroller
  useLayoutEffect(() => {
    if (active) button.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active]);
  const select = (target: OpenThreadTab) => {
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(target) });
  };
  const close = () => {
    const next = tabs.close(tab);
    if (active && next) select(next);
  };
  return (
    <div
      draggable
      className={`flex shrink-0 items-center rounded-md text-xs hover:bg-muted ${active ? "bg-muted font-medium text-foreground ring-1 ring-border" : "text-muted-foreground"}`}
      onDragStart={(event) => {
        draggedTab = tab;
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("application/x-t3-thread", scopedThreadKey(tab));
      }}
      onDragEnd={() => {
        draggedTab = null;
      }}
      onDragOver={(event) => {
        if (draggedTab) event.preventDefault();
      }}
      onDrop={(event) => {
        if (!draggedTab) return;
        event.preventDefault();
        tabs.move(draggedTab, tab);
        draggedTab = null;
      }}
      onAuxClick={(event) => {
        if (event.button === 1) close();
      }}
    >
      <SharedTooltipTrigger
        label={label}
        render={
          <button
            type="button"
            ref={button}
            aria-current={active ? "page" : undefined}
            aria-label={label}
            className="flex h-7 min-w-0 max-w-48 items-center gap-1.5 pr-1 pl-2"
            onClick={() => select(tab)}
          >
            {shell && isThreadWorking(shell) ? (
              <span className="size-1.5 shrink-0 rounded-full bg-info" aria-label={gt`Working`} />
            ) : null}
            <span className="truncate">{label}</span>
          </button>
        }
      />
      <button
        type="button"
        aria-label={`${gt`Close`} ${label}`}
        onClick={close}
        className="rounded p-1.5 text-muted-foreground hover:text-foreground"
      >
        <XIcon className="size-3" />
      </button>
    </div>
  );
}
