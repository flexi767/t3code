import { toServerClock } from "@t3tools/client-runtime/clock";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type EnvironmentThreadShell,
  formatWorkingDurationLabel,
  resolveThreadWorkingStartedAt,
  threadRuntimeIsActive,
} from "@t3tools/client-runtime/state/models";
import type {
  EnvironmentId,
  FactoryHostActivity,
  FleetRolloutBlockers,
  FleetRolloutStatus,
} from "@t3tools/contracts";
import { formatModelSlugName } from "@t3tools/shared/model";
import { Link } from "@tanstack/react-router";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import { ActivityIcon } from "lucide-react";
import { useState } from "react";

import { useNowSecond } from "../../hooks/useNowSecond";
import { formatBytes } from "../../lib/formatBytes";
import { compactSessionModel } from "../../lib/sessionLabels";
import { shouldShowInstanceBadge } from "../../providerInstances";
import { useThreadShells } from "../../state/entities";
import { type EnvironmentPresentation, useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { getTriggerDisplayModelName } from "../chat/providerIconUtils";
import { InlineButton } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem, useSidebarMobile } from "../ui/sidebar";
import { SessionUsageBadge } from "./SessionUsageBadge";
import {
  FactoryHostActivityRows,
  type FactoryHostControls,
  FactoryHostControlsRow,
  useFactoryHostActivity,
  useFactoryHostControls,
} from "./SidebarFactoryHostActivity";
import { HostActivityElapsed } from "./SidebarHostPressureWarning";
import type { SidebarProviderEntry } from "./SidebarThreadRow";

type ProviderEntries = ReadonlyMap<string, SidebarProviderEntry>;
export type HostProvidersByEnvironment = ReadonlyMap<string, ProviderEntries>;

const emptyProviderEntries: ProviderEntries = new Map();

const hostStatsOrder = new Map([
  ["m5", 0],
  ["m3", 1],
  ["r", 2],
  ["s", 3],
  ["r2", 4],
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
  const selection = thread?.modelSelection;
  const providerEntry =
    selection && providerEntries?.get(thread?.runtime?.providerInstanceId ?? selection.instanceId);
  const selectedModel = providerEntry?.models.find((model) => model.slug === selection?.model);
  const modelLabel = selectedModel
    ? getTriggerDisplayModelName(selectedModel, providerEntry?.driverKind)
    : selection && formatModelSlugName(selection.model);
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
          <span className="inline-flex min-w-0 items-center gap-1 text-secondary-label">
            <SessionUsageBadge
              environmentId={environmentId}
              threadId={threadId}
              working={status === "running"}
              showTokens={false}
            />
            {modelLabel ? (
              <span className="inline-flex min-w-0 items-center">
                {providerEntry ? (
                  <ProviderInstanceIcon
                    driverKind={providerEntry.driverKind}
                    displayName={providerEntry.displayName}
                    accentColor={providerEntry.accentColor}
                    acpRegistryAgentId={providerEntry.acpRegistryAgentId}
                    acpRegistryIconUrl={providerEntry.acpRegistryIconUrl}
                    showBadge={shouldShowInstanceBadge(providerEntry, providerEntries.values())}
                    size="compact"
                    iconClassName="opacity-60"
                  />
                ) : null}
                <span aria-label={modelLabel} className="truncate">
                  {compactSessionModel(modelLabel)}
                </span>
              </span>
            ) : null}
          </span>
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
  factoryActivity,
  controls,
  providerEntries,
  onNavigate,
}: {
  environment: EnvironmentPresentation;
  stats: boolean;
  activeThreads: ReadonlyArray<EnvironmentThreadShell>;
  factoryActivity: FactoryHostActivity | null;
  controls: FactoryHostControls | null;
  providerEntries: ProviderEntries | undefined;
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
        <h3 className="text-xs font-medium">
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
            {snapshot.cpuUtilization === null
              ? null
              : gt` · ${{ busy: Math.round(snapshot.cpuUtilization * 100) }}% CPU`}
            {snapshot.cpuLoadAverage === undefined
              ? null
              : gt` · Load ${{ loadOne: snapshot.cpuLoadAverage.oneMinute?.toFixed(2) ?? "–" }} / ${{ loadFive: snapshot.cpuLoadAverage.fiveMinutes.toFixed(2) }} / ${{ loadFifteen: snapshot.cpuLoadAverage.fifteenMinutes.toFixed(2) }}`}
            {snapshot.diskFreeBytes == null
              ? null
              : gt` · ${{ free: formatBytes(snapshot.diskFreeBytes) }} disk free`}
          </p>
        ) : null}
      </div>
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
  const activeByHost = new Map<EnvironmentId, EnvironmentThreadShell[]>();
  for (const thread of useThreadShells(stats)) {
    if (!threadRuntimeIsActive(thread.runtime)) continue;
    const active = activeByHost.get(thread.environmentId);
    if (active) active.push(thread);
    else activeByHost.set(thread.environmentId, [thread]);
  }
  if (environments.length === 0)
    return (
      <p className="text-2xs">
        <T>No hosts connected</T>
      </p>
    );
  return (
    <div className="divide-y divide-border/60">
      {environments.map((environment) => (
        <HostRow
          key={environment.environmentId}
          environment={environment}
          stats={stats}
          activeThreads={activeByHost.get(environment.environmentId) ?? []}
          factoryActivity={factoryActivity}
          controls={controls}
          providerEntries={
            stats
              ? (providersByEnvironment?.get(environment.environmentId) ?? emptyProviderEntries)
              : undefined
          }
          onNavigate={onNavigate}
        />
      ))}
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
              <ActivityIcon />
            </PopoverTrigger>
          }
        />
        <PopoverPopup
          side="top"
          align="start"
          className="w-[42rem] max-w-[calc(100vw-2rem)]"
          padding="compact"
        >
          <PopoverTitle>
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
