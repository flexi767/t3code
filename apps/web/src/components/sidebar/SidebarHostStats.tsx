import { Tabs } from "@base-ui/react/tabs";
import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type EnvironmentThreadShell,
  formatWorkingDurationLabel,
  resolveThreadWorkingStartedAt,
  threadRuntimeIsActive,
} from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  FactoryHostActivity,
  FactoryHostSettings,
  FleetRolloutBlockers,
} from "@t3tools/contracts/rpc";
import type { MemoryGuardSnapshot, FleetRolloutStatus } from "@t3tools/contracts/resourceTelemetry";
import {
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
} from "@t3tools/shared/usageLimits";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { Link } from "@tanstack/react-router";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import { ActivityIcon, XIcon } from "lucide-react";
import { type ComponentProps, useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useNowSecond } from "../../hooks/useNowSecond";
import { formatBytes } from "../../lib/formatBytes";
import { useThreadShells } from "../../state/entities";
import {
  type EnvironmentPresentation,
  useEnvironmentMachines,
  useEnvironments,
} from "../../state/environments";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";
import { Button, InlineButton } from "../ui/button";
import { Popover, PopoverClose, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem, useSidebarMobile } from "../ui/sidebar";
import {
  FactoryHostActivityRows,
  LandingQueues,
  FleetPanels,
  MainRed,
  type FactoryHostControls,
  FactoryHostControlsRow,
  useFactoryHostActivity,
  useFactoryHostControls,
} from "./SidebarFactoryHostActivity";
import { GrantEditor, GuardNotice, Placement, ResourceHistory } from "./GuardResources";
import { HostActivityElapsed } from "./SidebarHostPressureWarning";
import { ThreadModelUsage } from "./SidebarThreadModelUsage";
import type { SidebarProviderEntry } from "./SidebarThreadRow";

type ProviderEntries = ReadonlyMap<string, SidebarProviderEntry>;
export type HostProvidersByEnvironment = ReadonlyMap<string, ProviderEntries>;

const emptyProviderEntries: ProviderEntries = new Map();

const hostStatsOrder = new Map([
  ["m5", 0],
  ["m3", 1],
  ["r", 2],
  ["r2", 3],
  ["s", 4],
  ["k", 5],
]);

const reasons = {
  preparing: msg("Preparing to start"),
  starting: msg("Still starting"),
  waiting: msg("Waiting for your input"),
  running: msg("Cannot safely resume after restart"),
  queued: msg("Queued to start"),
} as const;

const phases = {
  queued: msg("Queued"),
  preparing: msg("Preparing"),
  starting: msg("Starting"),
  running: msg("Running"),
  waiting: msg("Waiting"),
} as const;

const rolloutPhases = {
  draining: msg("Draining turns"),
  stopping: msg("Stopping server"),
  "backing-up": msg("Backing up state"),
  starting: msg("Starting server"),
  verifying: msg("Verifying server"),
  "rolling-back": msg("Rolling back"),
} as const;

function RolloutPhase({
  environmentId,
  rollout,
}: {
  environmentId: EnvironmentId;
  rollout: FleetRolloutStatus;
}) {
  const gt = useGT();
  const messages = useMessages();
  const elapsed = formatWorkingDurationLabel(
    toServerClock(environmentId, useNowSecond()) - rollout.startedAt,
    messages,
  );
  return (
    <p className="text-muted-foreground text-2xs">
      {gt`${{ version: rollout.version }} · ${{ phase: messages(rolloutPhases[rollout.phase]) }} ${{ elapsed }}`}
    </p>
  );
}

function ThreadActivityRow({
  environmentId,
  thread,
  blocker,
  providerEntries,
  onNavigate,
}: {
  environmentId: EnvironmentId;
  thread?: EnvironmentThreadShell | undefined;
  blocker?: FleetRolloutBlockers[number];
  providerEntries: ProviderEntries | undefined;
  onNavigate: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const threadId = thread?.id ?? blocker?.threadId;
  if (threadId === undefined) return null;
  const ref = scopeThreadRef(environmentId, threadId);
  const status = thread?.runtime?.status ?? blocker?.status;
  const phase = status && status in phases ? m(phases[status as keyof typeof phases]) : undefined;
  const workflow = thread?.workflowRun;
  const requestedOnly = blocker
    ? blocker.startedAt === null
    : thread?.latestRun?.startedAt == null &&
      (status === "queued" || status === "preparing" || status === "starting");
  const timestamp = blocker
    ? (blocker.startedAt ?? blocker.requestedAt)
    : thread &&
      ((requestedOnly ? thread.latestRun?.requestedAt : resolveThreadWorkingStartedAt(thread)) ??
        thread.latestRun?.requestedAt);
  const since = timestamp ? Date.parse(timestamp) : NaN;
  return (
    <li className="min-w-0 text-xs [--inline-button-text-align:start] [--inline-button-white-space:normal]">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <InlineButton
          className="max-w-full"
          render={<Link to="/$environmentId/$threadId" params={buildThreadRouteParams(ref)} />}
          onClick={onNavigate}
        >
          <span className="min-w-0 wrap-anywhere">
            {thread?.title ?? blocker?.title ?? gt`Untitled thread`}
          </span>
        </InlineButton>
        {providerEntries === undefined ? null : (
          <ThreadModelUsage
            environmentId={environmentId}
            threadId={threadId}
            thread={thread}
            status={status}
            providerEntries={providerEntries}
          />
        )}
      </div>
      <p className="text-muted-foreground text-2xs">
        {Number.isFinite(since) ? (
          <HostActivityElapsed
            environmentId={environmentId}
            since={since}
            kind={requestedOnly ? "request" : "agent"}
            phase={phase}
            compact={status === "running"}
          />
        ) : (
          phase
        )}
        {blocker ? (
          <>
            {" · "}
            {m(reasons[blocker.status])}
          </>
        ) : null}
        {workflow ? (
          <>
            {" · "}
            <InlineButton
              render={
                <Link
                  to="/workflows"
                  search={{ env: workflow.environmentId, run: workflow.runId }}
                />
              }
              onClick={onNavigate}
            >
              {gt`${{ workflow: workflow.workflow }} · ${{ step: workflow.step }}`}
            </InlineButton>
          </>
        ) : null}
      </p>
    </li>
  );
}

function HostRow({
  environment,
  stats,
  activeThreads,
  threads,
  factoryActivity,
  controls,
  machine,
  providerEntries,
  providersByEnvironment,
  onNavigate,
}: {
  environment: EnvironmentPresentation;
  stats: boolean;
  activeThreads: ReadonlyArray<EnvironmentThreadShell>;
  threads: ReadonlyArray<EnvironmentThreadShell>;
  factoryActivity: FactoryHostActivity | null;
  controls: FactoryHostControls | null;
  machine: ComponentProps<typeof EnvironmentMachineIcon>["kind"];
  providerEntries: ProviderEntries | undefined;
  providersByEnvironment: HostProvidersByEnvironment | undefined;
  onNavigate: () => void;
}) {
  const gt = useGT();
  const { environmentId, label } = environment;
  const connected = environment.connection.phase === "connected";
  const query = useEnvironmentQuery(
    connected ? serverEnvironment.fleetRolloutBlockers({ environmentId, input: {} }) : null,
  );
  const snapshot = useEnvironmentQuery(
    stats && connected ? serverEnvironment.liveHostResources({ environmentId, input: {} }) : null,
  ).data;
  const blockers = query.error === null && connected ? query.data : null;
  const hasBlockers = blockers !== null && blockers.length > 0;
  const blockerThreadIds = new Set(blockers?.map(({ threadId }) => threadId));
  const otherThreads = connected ? activeThreads.filter(({ id }) => !blockerThreadIds.has(id)) : [];
  if (!stats && !hasBlockers) return null;
  return (
    <section className="space-y-1.5 py-2">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <h3 className="inline-flex items-baseline gap-1.5 text-xs font-medium">
          {stats ? (
            <EnvironmentMachineIcon
              aria-hidden
              kind={machine}
              className="size-3.5 self-center text-icon-muted"
            />
          ) : null}
          {stats ? (
            <InlineButton
              render={<Link to="/settings/diagnostics" search={{ machine: environmentId }} />}
              onClick={onNavigate}
            >
              {label}
            </InlineButton>
          ) : (
            label
          )}
        </h3>
        {stats && connected && controls ? (
          <FactoryHostControlsRow environment={environment} controls={controls} />
        ) : null}
        {!connected ? (
          <span className="text-2xs text-muted-foreground">{gt`Disconnected`}</span>
        ) : snapshot !== null ? (
          <p className="text-2xs text-muted-foreground">
            {gt`Mem ${{ used: ((snapshot.totalMemoryBytes - snapshot.availableMemoryBytes) / 1024 ** 3).toFixed(1) }}/${{ total: (snapshot.totalMemoryBytes / 1024 ** 3).toFixed(1) }} GB`}
            {snapshot.cpuUtilization === null ? null : (
              <>
                {" · "}
                <span className="text-foreground">
                  {Math.round(snapshot.cpuUtilization * 100)}%
                </span>{" "}
                {gt`CPU`}
              </>
            )}
            {snapshot.cpuLoadAverage === undefined ? null : (
              <>
                {" · "}
                {gt`Load`}{" "}
                <span className="text-foreground">
                  {snapshot.cpuLoadAverage.oneMinute?.toFixed(2) ?? "–"}
                </span>
                {" / "}
                <span className="text-foreground">
                  {snapshot.cpuLoadAverage.fiveMinutes.toFixed(2)}
                </span>
                {" / "}
                {snapshot.cpuLoadAverage.fifteenMinutes.toFixed(2)}
              </>
            )}
            {snapshot.diskFreeBytes == null
              ? null
              : gt` · ${{ free: formatBytes(snapshot.diskFreeBytes) }} disk free`}
          </p>
        ) : null}
      </div>
      {connected && snapshot?.memoryGuard ? (
        <MemoryGuardPanel
          environmentId={environmentId}
          guard={snapshot.memoryGuard}
          config={
            controls?.settings[snapshot.memoryGuard.resources?.host ?? label.trim().toLowerCase()]
          }
        />
      ) : null}
      {connected && snapshot?.rollout ? (
        <RolloutPhase environmentId={environmentId} rollout={snapshot.rollout} />
      ) : null}
      {hasBlockers ? (
        <div>
          <p className="text-2xs text-muted-foreground">
            {gt`${plural(
              { count: blockers.length },
              {
                one: part`Fleet update blocked by one turn`,
                other: part`Fleet update blocked by ${{ count: blockers.length }} turns`,
              },
            )}`}
          </p>
          <ul className="space-y-1.5">
            {blockers.map((blocker) => (
              <ThreadActivityRow
                key={blocker.runId}
                environmentId={environmentId}
                thread={activeThreads.find(({ id }) => id === blocker.threadId)}
                blocker={blocker}
                providerEntries={providerEntries}
                onNavigate={onNavigate}
              />
            ))}
          </ul>
        </div>
      ) : null}
      {otherThreads.length > 0 ? (
        <ul className="space-y-1.5">
          {otherThreads.map((thread) => (
            <ThreadActivityRow
              key={thread.id}
              environmentId={environmentId}
              thread={thread}
              providerEntries={providerEntries}
              onNavigate={onNavigate}
            />
          ))}
        </ul>
      ) : null}
      {factoryActivity ? (
        <FactoryHostActivityRows
          activity={factoryActivity}
          environment={environment}
          activeThreads={connected ? activeThreads : []}
          threads={threads}
          providerEntries={providerEntries}
          providersByEnvironment={providersByEnvironment}
          onNavigate={onNavigate}
        />
      ) : null}
    </section>
  );
}

export function FleetHostRows({
  stats = false,
  providersByEnvironment,
  onNavigate,
}: {
  stats?: boolean;
  providersByEnvironment?: HostProvidersByEnvironment;
  onNavigate: () => void;
}) {
  const { environments: catalog } = useEnvironments();
  const environments = catalog.filter(
    (environment) => environment.label.trim().toLowerCase() !== "j",
  );
  if (stats) {
    environments.sort(
      (left, right) =>
        (hostStatsOrder.get(left.label.trim().toLowerCase()) ?? hostStatsOrder.size) -
        (hostStatsOrder.get(right.label.trim().toLowerCase()) ?? hostStatsOrder.size),
    );
  }
  const factoryActivity = useFactoryHostActivity(environments, stats);
  const controls = useFactoryHostControls(environments, stats);
  const machines = useEnvironmentMachines();
  const activeByHost = new Map<EnvironmentId, EnvironmentThreadShell[]>();
  const threads = useThreadShells(stats);
  for (const thread of threads) {
    if (!threadRuntimeIsActive(thread.runtime)) continue;
    const active = activeByHost.get(thread.environmentId);
    if (active) active.push(thread);
    else activeByHost.set(thread.environmentId, [thread]);
  }
  const gt = useGT();
  const header = stats ? (
    <div className="mb-2 flex w-[min(81rem,calc(100vw-4rem))] items-center gap-3 border-b">
      {factoryActivity?.fleet ? (
        <Tabs.List className="flex min-w-0 @3xl:shrink-0 gap-4 overflow-x-auto text-xs text-muted-foreground [&>button]:border-b-2 [&>button]:border-transparent [&>button]:py-2 [&>button[data-active]]:border-primary [&>button[data-active]]:text-foreground">
          <Tabs.Tab value="hosts">
            <T>Hosts</T>
          </Tabs.Tab>
          <Tabs.Tab value="capacity">
            <T>Capacity</T>
          </Tabs.Tab>
          <Tabs.Tab value="landings">
            <T>Landings</T>
          </Tabs.Tab>
          <Tabs.Tab value="alerts">
            <T>Alerts</T>
          </Tabs.Tab>
        </Tabs.List>
      ) : null}
      <HostQuotaSummary />
      <MainRed activity={factoryActivity} />
      <div className="ms-auto max-w-[35%] shrink-0 wrap-anywhere">
        <GuardNotice expanded />
      </div>
      <PopoverClose render={<Button variant="ghost" size="icon-xs" aria-label={gt`Close`} />}>
        <XIcon />
      </PopoverClose>
    </div>
  ) : null;
  const hosts =
    environments.length === 0 ? (
      <p className="text-2xs">
        <T>No hosts connected</T>
      </p>
    ) : (
      <div
        className={
          stats
            ? "grid w-[min(81rem,calc(100vw-4rem))] grid-cols-1 @3xl:grid-cols-2"
            : "divide-y divide-border/60"
        }
      >
        {stats && factoryActivity && !factoryActivity.fleet ? (
          <LandingQueues activity={factoryActivity} />
        ) : null}
        {environments.map((environment) => (
          <div
            key={environment.environmentId}
            className={
              stats
                ? "min-w-0 border-t border-border/60 first:border-t-0 @3xl:nth-[2]:border-t-0 @3xl:odd:pr-3 @3xl:even:border-l @3xl:even:pl-3"
                : undefined
            }
          >
            <HostRow
              environment={environment}
              stats={stats}
              activeThreads={activeByHost.get(environment.environmentId) ?? []}
              threads={threads}
              factoryActivity={factoryActivity}
              controls={controls}
              machine={machines.get(environment.environmentId) ?? "server"}
              providerEntries={
                stats
                  ? (providersByEnvironment?.get(environment.environmentId) ?? emptyProviderEntries)
                  : undefined
              }
              providersByEnvironment={providersByEnvironment}
              onNavigate={onNavigate}
            />
          </div>
        ))}
      </div>
    );
  if (!stats) return hosts;
  if (!factoryActivity?.fleet)
    return (
      <>
        {header}
        {hosts}
      </>
    );
  return (
    <Tabs.Root defaultValue="hosts" className="w-[min(81rem,calc(100vw-4rem))] max-w-full">
      {header}
      <Tabs.Panel value="hosts">{hosts}</Tabs.Panel>
      <FleetPanels
        activity={factoryActivity}
        environments={environments}
        onNavigate={onNavigate}
        placement={
          <Placement
            settings={controls?.settings}
            environments={environments}
            running={
              new Map(
                environments.map((e) => [
                  e.environmentId,
                  activeByHost.get(e.environmentId)?.length ?? 0,
                ]),
              )
            }
          />
        }
      />
    </Tabs.Root>
  );
}

const hostQuotaOrder = new Map([
  ["codex", 0],
  ["claudeAgent", 1],
  ["antigravity", 2],
  ["opencode", 4],
]);

function HostQuotaSummary() {
  const gt = useGT();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const messages = useMessages();
  const pools = collectLimitPools(collectLimitAccounts(presentations, now), now).toSorted(
    (a, b) => (hostQuotaOrder.get(a.driver) ?? 3) - (hostQuotaOrder.get(b.driver) ?? 3),
  );
  return (
    <div className="flex min-w-0 items-center gap-4 overflow-x-auto text-2xs whitespace-nowrap tabular-nums [scrollbar-width:none] empty:hidden [&::-webkit-scrollbar]:hidden">
      {pools.map((pool) => {
        const windows = displayLimitWindows(pool).filter(
          (window) => window.kind === "weekly" || window.kind === "monthly",
        );
        const label = providerClients.get(pool.driver)?.label ?? String(pool.driver);
        const summary = windows.map((window) => {
          const reset = window.resets.find(({ at }) => at > now);
          const remaining = reset ? reset.at - now : 0;
          const minutes = remaining % 3_600_000;
          const duration =
            remaining >= 86_400_000 && minutes >= 60_000
              ? `${formatDuration(remaining, messages)} ${formatDuration(minutes, messages)}`
              : formatDuration(remaining, messages);
          return { window, countdown: reset ? `↻ ${duration}` : "" };
        });
        const primary = summary.find(({ window }) => window.kind === "weekly") ?? summary[0];
        if (!primary) return null;
        const title = [
          label,
          ...summary.map(({ window, countdown }) =>
            `${window.label} · ${gt`${{ remaining: window.remainingPercent }}% left`} ${countdown}`.trim(),
          ),
        ].join("\n");
        return (
          <SharedTooltipTrigger
            key={pool.driver}
            label={title}
            className="whitespace-pre-line"
            side="bottom"
            render={
              <span
                aria-label={title}
                role="img"
                className="inline-flex shrink-0 items-center gap-1"
              >
                <ProviderInstanceIcon driverKind={pool.driver} displayName={label} size="compact" />
                {primary.window.remainingPercent}%
                <span className="text-muted-foreground">{primary.countdown}</span>
              </span>
            }
          />
        );
      })}
    </div>
  );
}

export function SidebarHostStats({
  providersByEnvironment,
}: {
  providersByEnvironment: HostProvidersByEnvironment;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const { isMobile, setOpenMobile } = useSidebarMobile();
  return (
    <SidebarMenuItem className="shrink-0">
      <Popover open={open} onOpenChange={setOpen}>
        <SharedTooltipTrigger
          label={gt`Host stats`}
          render={
            <PopoverTrigger render={<SidebarMenuButton aria-label={gt`Host stats`} size="icon" />}>
              <div className="relative size-4 shrink-0">
                <ActivityIcon className="size-4" />
                <GuardNotice />
              </div>
            </PopoverTrigger>
          }
        />
        <PopoverPopup
          side="top"
          align="start"
          className="@container w-[84rem] max-w-[calc(100vw-2rem)]"
          padding="compact"
        >
          <PopoverTitle className="sr-only">
            <T>Host stats</T>
          </PopoverTitle>
          {open ? (
            <FleetHostRows
              stats
              providersByEnvironment={providersByEnvironment}
              onNavigate={() => {
                setOpen(false);
                if (isMobile) setOpenMobile(false);
              }}
            />
          ) : null}
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
}

function MemoryGuardPanel({
  environmentId,
  guard,
  config,
}: {
  config: FactoryHostSettings[string] | undefined;
  environmentId: EnvironmentId;
  guard: MemoryGuardSnapshot;
}) {
  const gt = useGT();
  const now = toServerClock(environmentId, useNowSecond());
  const stale = now - guard.time * 1000 > 45000;
  const peak = guard.peaks.reduce((max, p) => (p.kib > max.kib ? p : max), {
    kib: 0,
    name: "",
    hour: 0,
  });
  const gib = (kib: number) => (kib / 1048576).toFixed(2);
  const clock = (unix: number) =>
    new Date(unix * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  return (
    <details className="text-2xs tabular-nums text-muted-foreground">
      <summary className="cursor-pointer select-none">
        <span
          className={
            stale || !guard.enforcing || guard.pressureHold ? "text-destructive" : "text-foreground"
          }
        >
          {gt`Memory guard`} ·{" "}
          {stale
            ? gt`Stale`
            : !guard.enforcing
              ? gt`Observation only`
              : guard.pressureHold
                ? gt`Factory paused`
                : gt`Enforcing`}
        </span>{" "}
        · {guard.fast ? 2 : 15}s · {guard.warnGib} / {guard.hardGib} GiB
      </summary>
      <div className="mt-1 grid gap-1 border-l pl-2">
        <p>
          {gt`Warning / hard limit`} · {guard.warnGib} / {guard.hardGib} GiB
        </p>
        {guard.resources ? <ResourceHistory stats={guard.resources} config={config} /> : null}
        {guard.enforcing && !stale ? (
          <GrantEditor environmentId={environmentId} base={guard.hardGib} />
        ) : null}
        {Array.from(new Set(guard.exceptions)).map((item) => (
          <p key={item} className="break-words">
            {gt`Exception`} · {item}
          </p>
        ))}
        {Object.entries(guard.cooldowns).map(([task, until]) =>
          until * 1000 > now ? (
            <p key={task} className="text-destructive">
              {task} · {gt`Retry after`} {clock(until)}
            </p>
          ) : null,
        )}
        {peak.kib > 0 ? (
          <>
            <p>
              {gt`Hourly peaks`} · {peak.name} · {gib(peak.kib)} GiB
            </p>
            <div className="flex h-8 items-end gap-px">
              {guard.peaks.map((p) => (
                <SharedTooltipTrigger
                  key={p.hour}
                  label={clock(p.hour * 3600) + " · " + p.name + " · " + gib(p.kib) + " GiB"}
                  render={
                    <div
                      className="flex-1 rounded-t-sm bg-primary/60"
                      style={{ height: Math.max(3, (100 * p.kib) / peak.kib) + "%" }}
                    />
                  }
                />
              ))}
            </div>
            <div className="flex justify-between">
              <span>{clock(guard.peaks[0]!.hour * 3600)}</span>
              <span>{clock(guard.time)}</span>
            </div>
          </>
        ) : null}
        <p>
          {gt`Recent events`} · {guard.events.length}
        </p>
        <div className="max-h-36 overflow-y-auto">
          {guard.events.toReversed().map((e) => (
            <p key={e.time + "-" + e.identity + "-" + e.action} className="break-words">
              {clock(e.time)} · {e.action} · {e.name} · {gib(e.kib)} GiB {e.task}
            </p>
          ))}
        </div>
      </div>
    </details>
  );
}
