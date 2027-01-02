import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  type OpenThreadTab,
  THREAD_TAB_STATUS_TEXT,
  resolveThreadTabStatus,
  numberedTabResult,
  searchOpenThreadTabs,
} from "@t3tools/client-runtime/state/open-thread-tabs";
import { useThreadHasUnsentDraft } from "~/composerDraftStore";
import { environmentPresentations } from "~/state/presentation";
import { useUiStateStore } from "~/uiStateStore";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { SquarePenIcon, XIcon } from "lucide-react";
import {
  TopStatusIcon,
  resolveThreadStatusPresentation,
  draftPenClassName,
} from "../sidebar/SidebarThreadRow";
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { CommandPaletteContent } from "../CommandPaletteContent";
import {
  CommandDialog,
  CommandDialogPopup,
  CommandItem,
  CommandList,
  CommandShortcut,
} from "../ui/command";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { observeResize } from "~/lib/observeResize";
import { registerMenuAction } from "~/shortcuts/dispatcher";
import { useStableCallback } from "~/hooks/useStableCallback";
import { openThreadTabs as tabs } from "~/state/openThreadTabs";
import { environmentThreadShells } from "~/state/threads";
import { sidebarRevealState } from "../sidebar/routeReveal";
import { buildThreadRouteParams } from "~/threadRoutes";

let draggedTab: OpenThreadTab | null = null;
export function draggingThreadTab() {
  return draggedTab;
}

// Leave horizontal trackpad gestures and pinch zoom to Chromium.
function attachTabWheel(strip: HTMLDivElement) {
  const scroll = (event: WheelEvent) => {
    if (event.ctrlKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
    let delta = event.deltaY;
    if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) delta *= 16;
    if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) delta *= strip.clientWidth;
    const before = strip.scrollLeft;
    strip.scrollLeft += delta;
    if (strip.scrollLeft !== before) event.preventDefault();
  };
  strip.addEventListener("wheel", scroll, { passive: false });
  return () => strip.removeEventListener("wheel", scroll);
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
    <div
      ref={attachTabWheel}
      className="relative -mt-[clamp(0px,calc(var(--workspace-topbar-height,52px)/2_-_16px),10px)] flex shrink-0 gap-0.5 overflow-x-auto overscroll-x-contain border-b border-border/60 pr-0.5 pl-(--thread-controls-start) pt-px pb-0.5 [scrollbar-width:none] [-webkit-app-region:no-drag]"
    >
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
  const m = useMessages();
  const key = scopedThreadKey(tab);
  const localVisit = useUiStateStore((state) => state.threadLastVisitedAtById[key]);
  const shell = environmentThreadShells.threadShellAtom(tab);
  const label = useAtomValue(shell, (thread) => thread?.title) || tab.title || gt`Thread`;
  const phase = useAtomValue(environmentPresentations.connectionPhaseAtom(tab.environmentId));
  const hasDraft = useThreadHasUnsentDraft(tab);
  const status = useAtomValue(shell, (thread) =>
    resolveThreadTabStatus(thread, active, phase, localVisit),
  );
  const presentation = !status
    ? null
    : status === "offline"
      ? { icon: "connection" as const, className: "text-muted-foreground" }
      : resolveThreadStatusPresentation(gt, {
          status: status === "done" ? "ready" : status,
          goal: false,
          woke: false,
          unread: status === "done",
        });
  const statusLabel = status ? m(THREAD_TAB_STATUS_TEXT[status]) : undefined;
  const description = hasDraft
    ? [statusLabel, gt`Unsent draft`].filter(Boolean).join(" · ")
    : statusLabel;
  const tabRef = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep the current tab visible in the horizontal scroller
  useLayoutEffect(() => {
    const element = tabRef.current;
    if (!active || !element?.parentElement) return;
    const reveal = () => element.scrollIntoView({ block: "nearest", inline: "nearest" });
    reveal();
    return observeResize(element.parentElement, reveal);
  }, [active]);
  const select = (target: OpenThreadTab) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(target),
      ...(target === tab
        ? { state: sidebarRevealState(scopedThreadKey(target)), replace: active }
        : {}),
    });
  };
  const close = useStableCallback(() => {
    const next = tabs.close(tab);
    if (active && next) select(next);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mouse drivers can invoke the macOS Close Window menu item directly
  useLayoutEffect(() => {
    if (active) return registerMenuAction("window.close", close);
  }, [active, close]);
  return (
    <div
      ref={tabRef}
      draggable
      className={`flex max-w-48 min-w-24 items-center rounded-md text-xs hover:bg-muted ${active ? "bg-muted font-medium text-foreground ring-1 ring-border" : "text-muted-foreground"}`}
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
      <button
        type="button"
        aria-label={`${gt`Close`} ${label}`}
        onClick={close}
        className="inline-flex h-6 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground"
      >
        <XIcon className="size-3" />
      </button>
      <SharedTooltipTrigger
        label={description ? `${label} · ${description}` : label}
        render={
          <button
            type="button"
            aria-current={active ? "page" : undefined}
            aria-label={label}
            aria-description={description}
            className="flex h-6 min-w-0 flex-auto items-center gap-1 pr-1"
            onClick={() => select(tab)}
          >
            <span className="truncate">{label}</span>
            <span aria-hidden="true" className="inline-flex w-7 shrink-0 items-center gap-px">
              {presentation && (
                <TopStatusIcon icon={presentation.icon} className={presentation.className} />
              )}
              {hasDraft && <SquarePenIcon className={draftPenClassName} />}
            </span>
          </button>
        }
      />
    </div>
  );
}

export function OpenThreadTabSearch({ onClose }: { onClose: () => void }) {
  const gt = useGT();
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const list = useSyncExternalStore(tabs.subscribe, tabs.getSnapshot);
  const results = searchOpenThreadTabs(
    list.map((tab) => ({
      ...tab,
      title:
        appAtomRegistry.get(environmentThreadShells.quietThreadShellAtom(tab))?.title ||
        tab.title ||
        gt`Thread`,
    })),
    query,
  );
  const select = (tab: OpenThreadTab) => {
    onClose();
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(tab),
      state: sidebarRevealState(scopedThreadKey(tab)),
    });
  };
  const label = gt`Search threads`;
  return (
    <CommandDialog open onOpenChange={(open) => !open && onClose()}>
      <CommandDialogPopup
        aria-label={label}
        className="overflow-hidden"
        onBackdropPointerDown={onClose}
      >
        <CommandPaletteContent
          aria-label={label}
          footerActionLabel={gt`Open thread`}
          mode="none"
          value={query}
          onValueChange={setQuery}
          items={results.map(scopedThreadKey)}
          inputProps={{
            "aria-label": label,
            placeholder: label,
            onKeyDown: (event) => {
              if (
                event.nativeEvent.isComposing ||
                event.keyCode === 229 ||
                event.metaKey ||
                event.ctrlKey ||
                event.altKey ||
                event.shiftKey
              )
                return;
              const tab = numberedTabResult(results, event.key);
              if (!tab) return;
              event.preventDefault();
              event.stopPropagation();
              if (!event.repeat) select(tab);
            },
          }}
        >
          <CommandList className="min-h-0 overflow-y-auto">
            {results.length === 0 ? (
              <div
                role="status"
                className="py-6 text-center text-sm text-muted-foreground"
              >{gt`No results found.`}</div>
            ) : (
              results.map((tab, index) => (
                <CommandItem
                  key={scopedThreadKey(tab)}
                  value={scopedThreadKey(tab)}
                  onClick={() => select(tab)}
                >
                  <span className="truncate" dir="auto">
                    {tab.title}
                  </span>
                  {index < 9 ? <CommandShortcut>{String(index + 1)}</CommandShortcut> : null}
                </CommandItem>
              ))
            )}
          </CommandList>
        </CommandPaletteContent>
      </CommandDialogPopup>
    </CommandDialog>
  );
}
