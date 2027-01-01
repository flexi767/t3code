import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { OpenThreadTab } from "@t3tools/client-runtime/state/open-thread-tabs";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { XIcon } from "lucide-react";
import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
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
  const shell = useAtomValue(environmentThreadShells.quietThreadShellAtom(tab));
  const label = shell?.title || tab.title || gt`Thread`;
  const working = shell && isThreadWorking(shell);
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
        label={label}
        render={
          <button
            type="button"
            aria-current={active ? "page" : undefined}
            aria-label={label}
            className="flex h-6 min-w-0 flex-auto items-center gap-1 pr-1"
            onClick={() => select(tab)}
          >
            <span className="truncate">{label}</span>
            <span
              className="size-1.5 shrink-0 rounded-full bg-info"
              style={{ visibility: working ? "visible" : "hidden" }}
              aria-label={gt`Working`}
            />
          </button>
        }
      />
    </div>
  );
}
