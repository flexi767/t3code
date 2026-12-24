import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { hostReportsMoveBlockers, threadCanMoveNow } from "@t3tools/client-runtime/state/peerLinks";
import {
  canHideHostPressureUntilClear,
  type HostPressureHide,
  HostPressureDismissals,
  hideHostPressure,
  macOSMemoryMessage,
  shownHostPressureKinds,
} from "@t3tools/client-runtime/host-pressure-dismissals";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type EnvironmentThreadShell,
  formatWorkingDurationLabel,
  resolveThreadWorkingStartedAt,
} from "@t3tools/client-runtime/state/models";
import {
  hostPressureRanking,
  type HostPressure,
  type HostPressureAgent,
  type HostPressureKind,
} from "@t3tools/contracts/resourceTelemetry";
import { threadIssueKeyOf } from "@t3tools/contracts/issue";
import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages, plural, part } from "gt-react";
import { CalendarClockIcon, CircleCheckIcon, ClockIcon, TriangleAlertIcon } from "lucide-react";
import { memo, useId } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useNowSecond } from "../../hooks/useNowSecond";
import { useClientSettings } from "../../hooks/useSettings";
import { formatBytes } from "../../lib/formatBytes";
import { useServerConfigs, useThreadShells } from "../../state/entities";
import { environmentHostPressureAtom, environmentPresentations } from "../../state/presentation";
import { canMoveThreadsAtom, openThreadHandoffDialog } from "../../state/threadHandoff";
import { textDirection } from "../../textDirection";
import { buildThreadRouteParams } from "../../threadRoutes";
import { formatNumericDateTime } from "../../timestampFormat";
import { useForceStopThread } from "../chat/useForceStopThread";
import { Button, InlineButton } from "../ui/button";
import { Popover, PopoverClose, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";

type GT = ReturnType<typeof useGT>;
type Strained = {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly pressure: HostPressure;
  /** Visible warnings, most actionable first. */
  readonly kinds: ReadonlyArray<HostPressureKind>;
};

const DISMISSALS_KEY = "t3code:host-pressure-dismissals";

export const SidebarHostPressureWarning = memo(function SidebarHostPressureWarning() {
  const gt = useGT();
  const dismissLabelId = useId();
  const configs = useServerConfigs();
  const pressures = useAtomValue(environmentHostPressureAtom);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const [dismissals, setDismissals] = useLocalStorage(DISMISSALS_KEY, [], HostPressureDismissals);
  // A timed hide ends on the minute it is due.
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const strained = [...configs].flatMap(([environmentId, config]): ReadonlyArray<Strained> => {
    const pressure = pressures.get(environmentId);
    // A disconnected machine's last sample is stale, not a current warning.
    const connected = presentations.get(environmentId)?.connection.phase === "connected";
    if (!connected || pressure === undefined) return [];
    const kinds = shownHostPressureKinds(dismissals, { environmentId, pressure }, now);
    return kinds.length > 0
      ? [{ environmentId, label: config.environment.label, pressure, kinds }]
      : [];
  });
  if (strained.length === 0) return null;
  // One icon in the footer utility row, so warnings never shift the thread list above.
  const fullTitle = strained
    .map(({ label, pressure }) => {
      const used = pressure.measurements?.memoryUsedBytes;
      const memory = used == null ? gt`n/a` : formatBytes(used);
      const load = pressure.measurements?.cpuLoadOne?.toFixed(1) ?? gt`n/a`;
      return gt`${{ label }} mem:${{ memory }} cpu:${{ load }}`;
    })
    .join(" · ");
  // The click time, not the minute tick, so an hour is a full hour.
  const hide = (choice: HostPressureHide) =>
    setDismissals((current) => hideHostPressure(current, strained, choice, Date.now()));
  const canHideUntilClear = canHideHostPressureUntilClear(strained);
  return (
    <SidebarMenuItem className="ms-auto shrink-0 [&+[data-sidebar-update]]:ms-0 @max-[14.5rem]:[&+[data-sidebar-update]]:-ms-0.5">
      <Popover>
        <SharedTooltipTrigger
          render={
            <PopoverTrigger
              render={
                <SidebarMenuButton
                  size="icon"
                  type="button"
                  aria-label={fullTitle}
                  data-host-pressure={strained.map((entry) => entry.environmentId).join(" ")}
                />
              }
            />
          }
          label={fullTitle}
        >
          <span className="inline-flex text-warning-foreground">
            <TriangleAlertIcon className="size-4" />
          </span>
        </SharedTooltipTrigger>
        <PopoverPopup side="top" align="end" padding="compact" width="lg">
          <PressureDetails strained={strained} />
          <div
            role="group"
            aria-labelledby={dismissLabelId}
            className="mt-3 border-t border-border/60 pt-2"
          >
            <p id={dismissLabelId} className="text-xs text-muted-foreground">
              <T>Dismiss notice</T>
            </p>
            <div className="-mx-2 mt-1 flex flex-col">
              {canHideUntilClear ? (
                <Button variant="ghost" size="compact" onClick={() => hide("untilClear")}>
                  <CircleCheckIcon />
                  <span className="me-auto">
                    <T>Until it clears</T>
                  </span>
                </Button>
              ) : null}
              <Button variant="ghost" size="compact" onClick={() => hide("hour")}>
                <ClockIcon />
                <span className="me-auto">
                  <T>For 1 hour</T>
                </span>
              </Button>
              <Button variant="ghost" size="compact" onClick={() => hide("tomorrow")}>
                <CalendarClockIcon />
                <span className="me-auto">
                  <T>Until tomorrow</T>
                </span>
              </Button>
            </div>
          </div>
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
});

function pressureKindLabel(gt: GT, kind: HostPressureKind): string {
  switch (kind) {
    case "memory":
      return gt`Memory pressure`;
    case "cpu":
      return gt`CPU contention`;
    case "io":
      return gt`Storage I/O stalls`;
    case "disk":
      return gt`Low disk space`;
  }
}

function pressureMeasurements(gt: GT, kind: HostPressureKind, pressure: HostPressure): string[] {
  const values = pressure.measurements;
  switch (kind) {
    case "memory": {
      const used = values?.memoryUsedBytes;
      const total = values?.memoryTotalBytes;
      const stalled = values?.memoryStalledPercent;
      const agentStalled = values?.agentMemoryStalledPercent;
      return [
        ...(used != null && total != null
          ? [gt`${{ used: formatBytes(used) }} used of ${{ total: formatBytes(total) }}`]
          : []),
        ...(stalled != null
          ? [gt`Host fully stalled on memory ${{ stalled }}% of the time (10-second average)`]
          : []),
        ...(agentStalled != null
          ? [
              gt`Agents fully stalled on memory ${{ agentStalled }}% of the time (10-second average)`,
            ]
          : []),
      ];
    }
    case "cpu": {
      const load = values?.cpuLoadOne;
      const busy = values?.cpuBusyPercent;
      const waiting = values?.cpuWaitingPercent;
      return [
        ...(values !== undefined && load != null
          ? [
              gt`1-minute load ${{ load: load.toFixed(1) }} · ${{ count: values.cpuCount }} CPUs available`,
            ]
          : []),
        ...(busy != null ? [gt`${{ busy }}% CPU capacity in use`] : []),
        ...(waiting != null
          ? [gt`${{ waiting }}% of time waiting for CPU (1-minute average)`]
          : []),
      ];
    }
    case "io": {
      const stalled = values?.ioStalledPercent;
      return stalled != null
        ? [gt`${{ stalled }}% of time fully stalled waiting on I/O (1-minute average)`]
        : [];
    }
    case "disk": {
      if (pressure.diskFreeBytes === null) return [];
      const free = formatBytes(pressure.diskFreeBytes);
      const total = values?.diskTotalBytes;
      return [
        total == null
          ? gt`${{ free }} free`
          : gt`${{ free }} free of ${{ total: formatBytes(total) }}`,
      ];
    }
  }
}

export function HostActivityElapsed(props: {
  readonly environmentId: EnvironmentId;
  readonly since: number | null;
  readonly kind: "pressure" | "agent" | "request" | "wait";
  readonly compact?: boolean;
  readonly queuePosition?: number;
  readonly phase?: string | undefined;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const messages = useMessages();
  const now = useNowSecond();
  const since = props.since;
  if (since === null || !Number.isFinite(since)) return <T>Start time unavailable</T>;
  const dateTime = new Date(since).toISOString();
  const started = formatNumericDateTime(dateTime, timestampFormat);
  const duration = formatWorkingDurationLabel(
    toServerClock(props.environmentId, now) - since,
    messages,
  );
  if (props.queuePosition !== undefined) {
    return (
      <time dateTime={dateTime}>
        {gt`Queue #${{ position: props.queuePosition }} · ${{ duration }} · in line since ${{ started: started.replace(", ", " ") }}`}
      </time>
    );
  }
  if (props.kind === "wait" || props.compact) {
    const compactStart = started.replace(", ", " ");
    return (
      <time dateTime={dateTime}>
        {props.kind === "wait"
          ? gt`${{ duration }} · waiting since ${{ started: compactStart }}`
          : gt`${{ duration }} · started ${{ started: compactStart }}`}
      </time>
    );
  }
  if (props.phase !== undefined) {
    const phase = props.phase;
    const compactStart = started.replace(", ", " ");
    return (
      <time dateTime={dateTime}>
        {props.kind === "request"
          ? gt`${{ phase }} ${{ duration }} · Requested ${{ started: compactStart }}`
          : gt`${{ phase }} ${{ duration }} · Started ${{ started: compactStart }}`}
      </time>
    );
  }
  return (
    <time dateTime={dateTime}>
      {props.kind === "pressure"
        ? gt`Severe since ${{ started }} · ${{ duration }}`
        : props.kind === "request"
          ? gt`Requested ${{ started }} · ${{ duration }}`
          : gt`Started ${{ started }} · ${{ duration }}`}
    </time>
  );
}

function PressureDetails(props: { readonly strained: ReadonlyArray<Strained> }) {
  const gt = useGT();
  const m = useMessages();
  const threads = useThreadShells();
  const only = props.strained.length === 1 ? props.strained[0] : undefined;
  return (
    <>
      <PopoverTitle>
        {only ? gt`${{ host: only.label }} is under pressure` : gt`Hosts under pressure`}
      </PopoverTitle>
      {props.strained.map((entry) => (
        <section key={entry.environmentId} className="mt-3 space-y-3">
          {only === undefined ? (
            <h3 dir="auto" className="text-xs font-medium">
              {entry.label}
            </h3>
          ) : null}
          {entry.kinds.includes("memory") && entry.pressure.macOSMemory ? (
            <p className="text-2xs text-muted-foreground">
              {m(macOSMemoryMessage(entry.pressure.macOSMemory, formatBytes))}
            </p>
          ) : null}
          <dl className="space-y-2">
            {entry.kinds.map((kind) => {
              const readings = pressureMeasurements(gt, kind, entry.pressure);
              return (
                <div key={kind}>
                  <dt className="text-xs font-medium">{pressureKindLabel(gt, kind)}</dt>
                  <dd className="text-2xs text-muted-foreground">
                    <div>
                      {readings.length ? readings.join(" · ") : gt`Measurement unavailable`}
                    </div>
                    <HostActivityElapsed
                      environmentId={entry.environmentId}
                      since={entry.pressure.severeSince?.[kind] ?? null}
                      kind="pressure"
                    />
                  </dd>
                </div>
              );
            })}
          </dl>
          <AgentList entry={entry} threads={threads} />
        </section>
      ))}
    </>
  );
}

function AgentList(props: {
  readonly entry: Strained;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
}) {
  const gt = useGT();
  const { entry } = props;
  const threads = new Map(
    props.threads
      .filter((thread) => thread.environmentId === entry.environmentId)
      .map((thread) => [thread.id, thread]),
  );
  const running = [...threads.values()]
    .filter((thread) => thread.runtime?.status === "running")
    .map((thread) => {
      const started = resolveThreadWorkingStartedAt(thread);
      return { thread, since: started === null ? null : Date.parse(started) };
    })
    .sort((a, b) => (a.since ?? Infinity) - (b.since ?? Infinity));
  const rankedBy = hostPressureRanking(entry.pressure);
  const forceStop = useForceStopThread(entry.environmentId);
  const heavy = new Map(entry.pressure.heaviestAgents.map((agent) => [agent.threadId, agent]));
  const runningIds = new Set(running.map(({ thread }) => thread.id));
  const otherHeavy = entry.pressure.heaviestAgents.filter(
    (agent) => agent.threadId === null || !runningIds.has(agent.threadId),
  );
  return (
    <>
      <div>
        <h3 className="text-xs font-medium">
          {gt`${plural(
            { count: running.length },
            {
              one: part`1 agent running`,
              other: part`${{ count: running.length }} agents running`,
            },
          )}`}
        </h3>
        {running.length > 0 ? (
          <ul className="mt-1 space-y-2">
            {running.map(({ thread, since }) => (
              <HostPressureAgentRow
                key={thread.id}
                environmentId={entry.environmentId}
                threadId={thread.id}
                thread={thread}
                agent={heavy.get(thread.id)}
                rankedBy={rankedBy}
                forceStop={forceStop}
                started={{ since }}
              />
            ))}
          </ul>
        ) : null}
      </div>
      {otherHeavy.length > 0 ? (
        <div>
          <h3 className="text-xs font-medium">
            <T>Other agent resource use</T>
          </h3>
          <ul className="mt-1 space-y-1">
            {otherHeavy.map((agent, index) => (
              <HostPressureAgentRow
                key={agent.threadId ?? `${agent.agent}:${index}`}
                environmentId={entry.environmentId}
                threadId={agent.threadId}
                thread={agent.threadId === null ? undefined : threads.get(agent.threadId)}
                agent={agent}
                rankedBy={rankedBy}
                forceStop={forceStop}
              />
            ))}
          </ul>
        </div>
      ) : null}
    </>
  );
}

/** Memory or cores, whichever the server ranked agents by. */
export function hostPressureAgentUsage(
  gt: GT,
  agent: HostPressureAgent,
  rankedBy: "memory" | "cpu",
): string {
  return rankedBy === "memory" || agent.cpuCores === null
    ? formatBytes(agent.memoryBytes)
    : gt`${plural(
        { count: agent.cpuCores },
        {
          one: part`${{ count: agent.cpuCores }} core`,
          other: part`${{ count: agent.cpuCores }} cores`,
        },
      )}`;
}

function HostPressureAgentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly thread: EnvironmentThreadShell | undefined;
  readonly agent: HostPressureAgent | undefined;
  readonly rankedBy: "memory" | "cpu";
  readonly forceStop: ReturnType<typeof useForceStopThread>;
  readonly started?: { readonly since: number | null };
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { threadId, agent, thread, forceStop } = props;
  const threadRef = threadId === null ? null : scopeThreadRef(props.environmentId, threadId);
  const reportsBlockers = hostReportsMoveBlockers(useServerConfigs().get(props.environmentId));
  const canMove =
    useAtomValue(canMoveThreadsAtom(props.environmentId)) &&
    reportsBlockers &&
    thread !== undefined &&
    threadCanMoveNow(thread);
  const name =
    thread?.title ??
    (threadId === null && agent !== undefined
      ? gt`${{ agent: agent.agent }} (shared)`
      : agent?.agent);
  return (
    <li className="min-w-0">
      <div className="flex min-w-0 items-center gap-2 text-2xs">
        {threadRef === null ? (
          <span dir="auto" className="min-w-0 flex-1 truncate">
            {name}
          </span>
        ) : (
          <span className="min-w-0 flex-1 truncate *:max-w-full">
            <InlineButton
              onClick={() =>
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: buildThreadRouteParams(threadRef),
                })
              }
            >
              <span dir={textDirection(name ?? "")} className="truncate">
                {name}
              </span>
            </InlineButton>
          </span>
        )}
        {agent !== undefined ? (
          <span className="shrink-0 text-muted-foreground tabular-nums">
            {hostPressureAgentUsage(gt, agent, props.rankedBy)}
          </span>
        ) : null}
        {threadRef !== null && canMove ? (
          <PopoverClose
            render={<InlineButton tone="muted" />}
            onClick={() => openThreadHandoffDialog(threadRef)}
          >
            <T>Move</T>
          </PopoverClose>
        ) : null}
        {agent !== undefined && threadId !== null && forceStop.canForceStop ? (
          <InlineButton
            tone="muted"
            disabled={forceStop.stoppingThreadId === threadId}
            onClick={() => void forceStop.forceStopThread(threadId)}
          >
            {forceStop.stoppingThreadId === threadId ? <T>Force stopping...</T> : <T>Force stop</T>}
          </InlineButton>
        ) : null}
      </div>
      {props.started !== undefined ? (
        <div className="text-2xs text-muted-foreground">
          <HostActivityElapsed
            environmentId={props.environmentId}
            since={props.started.since}
            kind="agent"
          />
          {thread?.issues?.map((issue) => (
            <div key={threadIssueKeyOf(issue)} className="wrap-anywhere">
              <span className="text-foreground">
                {issue.tracker === "github"
                  ? `${issue.scope}${issue.displayKey}`
                  : issue.displayKey}
              </span>
              {" · "}
              {issue.title}
            </div>
          ))}
        </div>
      ) : null}
    </li>
  );
}
