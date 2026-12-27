import { Tabs } from "@base-ui/react/tabs";
import { useNowSecond } from "../../hooks/useNowSecond";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { AuthDiagnosticsReadScope, AuthEnvironmentMaintainScope } from "@t3tools/contracts/auth";
import {
  type FactoryHostActivity,
  type FactoryHostSettingInput,
  type FactoryHostSettings,
} from "@t3tools/contracts/rpc";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";

import { type ReactNode, useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import type { EnvironmentPresentation } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { formatNumericDateTime } from "../../timestampFormat";
import { InlineButton } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { HostActivityElapsed } from "./SidebarHostPressureWarning";
import { ThreadModelUsage } from "./SidebarThreadModelUsage";
import type { SidebarProviderEntry } from "./SidebarThreadRow";

const FACTORY_DASHBOARD = "https://sf.topkoli.com";
const normalizedHost = (name: string) => name.trim().toLowerCase();

function isHost(environment: EnvironmentPresentation, name: string) {
  const label = normalizedHost(environment.label);
  const serverLabel = normalizedHost(environment.serverConfig?.environment.label ?? label);
  return name === label || name === serverLabel || (name === "r" && serverLabel === "rj");
}

export function useFactoryHostActivity(
  environments: ReadonlyArray<EnvironmentPresentation>,
  enabled: boolean,
) {
  const source = enabled
    ? environments.find(
        (environment) => environment.connection.phase === "connected" && isHost(environment, "r"),
      )
    : undefined;
  const environmentId = source?.environmentId ?? null;
  const allowed = useEnvironmentScope(environmentId, AuthDiagnosticsReadScope);
  const query = useEnvironmentQuery(
    environmentId !== null && allowed
      ? serverEnvironment.factoryHostActivity({ environmentId, input: {} })
      : null,
  );
  return query.error === null ? query.data : null;
}

export type FactoryHostControls = {
  settings: FactoryHostSettings;
  set: ((input: FactoryHostSettingInput) => Promise<void>) | null;
};

export function useFactoryHostControls(
  environments: ReadonlyArray<EnvironmentPresentation>,
  enabled: boolean,
): FactoryHostControls | null {
  const source = enabled
    ? environments.find(
        (environment) => environment.connection.phase === "connected" && isHost(environment, "r"),
      )
    : undefined;
  const environmentId = source?.environmentId ?? null;
  const allowed = useEnvironmentScope(environmentId, AuthDiagnosticsReadScope);
  const canWrite = useEnvironmentScope(environmentId, AuthEnvironmentMaintainScope);
  const query = useEnvironmentQuery(
    environmentId !== null && allowed
      ? serverEnvironment.factoryHostSettings({ environmentId, input: {} })
      : null,
  );
  const gt = useGT();
  const run = useAtomCommand(serverEnvironment.setFactoryHostSetting);
  if (query.error !== null || query.data === null) return null;
  return {
    settings: query.data,
    set:
      environmentId !== null && canWrite
        ? async (input) => {
            const result = await run({ environmentId, input });
            query.refresh();
            if (result._tag === "Success" && result.value === null) {
              toastManager.add({ type: "error", title: gt`Could not confirm the Factory change` });
            }
          }
        : null,
  };
}

// Where a Factory project's worker worktrees live under `~/.t3/worktrees`.
const WORKTREE_DIRECTORIES: Record<string, string> = { caria: "caria", cai: "factory", sf: "SF" };

const AGENT_COUNTS = Array.from({ length: 33 }, (_, count) => count);
const VERIFY_COUNTS = [1, 2, 3, 4, 5, 6];

function CountSelect({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: number;
  options: ReadonlyArray<number>;
  onChange: ((value: number) => void) | null;
}) {
  return (
    <span className="inline-flex items-center gap-x-0.5">
      {label}
      <Select
        value={value}
        disabled={onChange === null}
        onValueChange={(next) => {
          if (typeof next === "number" && next !== value) onChange?.(next);
        }}
      >
        <SelectTrigger size="xs" variant="ghost" aria-label={label} className="min-w-0">
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          {options.map((count) => (
            <SelectItem key={count} value={count}>
              {count}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </span>
  );
}

export function FactoryHostControlsRow({
  environment,
  controls,
}: {
  environment: EnvironmentPresentation;
  controls: FactoryHostControls;
}) {
  const gt = useGT();
  const [pending, setPending] = useState(false);
  const entries = Object.entries(controls.settings);
  const entry =
    entries.find(([host]) => host === normalizedHost(environment.label)) ??
    entries.find(([host]) => isHost(environment, host));
  if (!entry) return null;
  const [host, { drain, moveDrain, maxRuns, verifySlots }] = entry;
  const draining = drain || moveDrain === true;
  const moveSource = "move-host";
  const { set } = controls;
  return (
    <span className="inline-flex items-center gap-x-2 text-2xs text-muted-foreground [&_[data-slot=inline-button]]:text-2xs [&_[data-slot=inline-button]]:font-normal [&_[data-slot=select-trigger]]:h-auto [&_[data-slot=select-trigger]]:gap-0.5 [&_[data-slot=select-trigger]]:px-0.5 [&_[data-slot=select-trigger]]:text-2xs">
      <InlineButton
        disabled={set === null || pending || moveDrain == null}
        onClick={() => {
          if (!set || pending || moveDrain == null) return;
          setPending(true);
          void set(
            moveDrain
              ? { host, setting: "resumeMove", expectedDrain: drain }
              : { host, setting: "drain", value: !drain },
          ).finally(() => setPending(false));
        }}
      >
        {draining ? gt`Resume` : gt`Drain`}
      </InlineButton>
      {draining ? <span>{gt`Draining`}</span> : null}
      {moveDrain ? (
        <span>
          {drain ? gt`Settings` + " + " : ""}
          {moveSource}
        </span>
      ) : null}
      {moveDrain == null ? (
        <span>
          {moveSource} · {gt`Unknown`}
        </span>
      ) : null}
      <CountSelect
        label={gt`Agents`}
        value={maxRuns}
        options={AGENT_COUNTS}
        onChange={set && ((value) => void set({ host, setting: "maxRuns", value }))}
      />
      <CountSelect
        label={gt`Verifies`}
        value={verifySlots}
        options={VERIFY_COUNTS}
        onChange={set && ((value) => void set({ host, setting: "verifySlots", value }))}
      />
    </span>
  );
}

function failureUrl(failure: FactoryHostActivity["failures"][number]) {
  if (failure.kind === "verify" && failure.id !== null) {
    return `${FACTORY_DASHBOARD}/verify/${encodeURIComponent(failure.id)}`;
  }
  if (failure.kind === "landing" && failure.endEventId) {
    return `${FACTORY_DASHBOARD}/landings?selected=${encodeURIComponent(failure.endEventId)}`;
  }
  const filters = new URLSearchParams({ host: failure.host });
  if (failure.issue !== null) filters.set("issue", String(failure.issue));
  if (failure.project !== null) filters.set("project", failure.project);
  if (failure.kind === "verify") {
    filters.set("outcome", "failed");
    return `${FACTORY_DASHBOARD}/verifies?${filters}`;
  }
  filters.set("result", "failed");
  if (failure.id !== null) filters.set("landing", failure.id);
  return `${FACTORY_DASHBOARD}/landings?${filters}`;
}

function targetLabel(project: string | null, issue: number | null) {
  return issue === null ? project : `${project ?? ""} #${issue}`.trim();
}

function QueueAge({ since }: { since: string }) {
  const messages = useMessages();
  const now = useNowSecond();
  return (
    <time className="whitespace-nowrap" dateTime={since}>
      {formatDuration(Math.max(0, now - Date.parse(since)), messages)}
    </time>
  );
}

export function LandingQueues({ activity }: { activity: FactoryHostActivity }) {
  const messages = useMessages();
  const ranked = (activity.fleet ? [] : (activity.running ?? []))
    .flatMap(({ kind, queue, host, project, issue }) =>
      kind === "landing" && queue ? [{ ...queue, host, project, issue }] : [],
    )
    .toSorted((a, b) => a.position - b.position);
  const waiting = activity.waitingLandings ?? [];
  return (
    <div className="col-span-full flex flex-wrap items-baseline gap-x-4 gap-y-1 pb-2 text-2xs tabular-nums text-muted-foreground">
      <a
        className="font-semibold hover:underline"
        href={`${FACTORY_DASHBOARD}/queue`}
        target="_blank"
        rel="noreferrer"
      >
        <T>Landing queue</T>
      </a>
      {ranked.map(({ position, host, project, issue, enteredAt }) => (
        <span key={`${project}:${issue}:${position}`}>
          <strong>#{position}</strong> {targetLabel(project, issue)} · {host} ·{" "}
          <QueueAge since={enteredAt} />
        </span>
      ))}
      {waiting.length > 0 ? (
        <strong>
          <T>Waiting for a slot</T>
        </strong>
      ) : null}
      {waiting.map(({ host, pid, project, issue, waitingSince, waitMs }) => (
        <span key={`${host}:${pid}`}>
          {[targetLabel(project, issue), host].filter(Boolean).join(" · ")}
          {waitingSince ? (
            <>
              {" "}
              · <QueueAge since={waitingSince} />
            </>
          ) : waitMs != null ? (
            ` · ${formatDuration(waitMs, messages)}`
          ) : null}
        </span>
      ))}
    </div>
  );
}

export function FactoryHostActivityRows({
  activity,
  environment,
  activeThreads,
  threads,
  providerEntries,
  providersByEnvironment,
  onNavigate,
}: {
  activity: FactoryHostActivity;
  environment: EnvironmentPresentation;
  activeThreads: ReadonlyArray<EnvironmentThreadShell>;
  threads: ReadonlyArray<EnvironmentThreadShell>;
  providerEntries: ReadonlyMap<string, SidebarProviderEntry> | undefined;
  providersByEnvironment:
    | ReadonlyMap<string, ReadonlyMap<string, SidebarProviderEntry>>
    | undefined;
  onNavigate: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const supervisors = activity.supervisors.filter(({ host }) =>
    isHost(environment, normalizedHost(host)),
  );
  const failures = activity.failures.filter(({ host }) =>
    isHost(environment, normalizedHost(host)),
  );
  const checks = [
    ...(activity.running ?? []).map(({ kind, startedAt, host, issue, project, queue }) => ({
      kind,
      since: startedAt,
      waitMs: null,
      queue,
      host,
      issue,
      project,
      key: `${kind}:${startedAt}:${project}:${issue}`,
    })),
    ...(activity.waitingLandings ?? []).map(
      ({ waitingSince, waitMs, host, pid, issue, project }) => ({
        kind: "waiting" as const,
        since: waitingSince,
        waitMs,
        queue: undefined,
        host,
        issue,
        project,
        key: `waiting:${pid}:${waitingSince}`,
      }),
    ),
  ].filter(({ host }) => isHost(environment, normalizedHost(host)));
  if (supervisors.length === 0 && checks.length === 0 && failures.length === 0) return null;
  // A worker's worktree is named for its issue. Its checks may run on another host, so every host's threads count.
  const issueUsage = (issue: number | null, project: string | null) => {
    const directory = project === null ? undefined : WORKTREE_DIRECTORIES[project.toLowerCase()];
    const pattern = issue === null ? null : new RegExp(`issue-(?:sf-)?${issue}(?!\\d)`);
    const thread =
      pattern === null
        ? undefined
        : threads
            .filter(
              ({ worktreePath, branch }) =>
                pattern.test(`${worktreePath ?? ""} ${branch ?? ""}`) &&
                (directory === undefined || (worktreePath ?? "").includes(`/${directory}/`)),
            )
            .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0];
    const entries = thread && providersByEnvironment?.get(thread.environmentId);
    return thread && entries ? (
      <>
        {" · "}
        <ThreadModelUsage
          environmentId={thread.environmentId}
          threadId={thread.id}
          thread={thread}
          status={thread.runtime?.status}
          providerEntries={entries}
        />
      </>
    ) : null;
  };

  return (
    <div className="text-muted-foreground text-2xs">
      <p>
        <T>Software Factory</T>
      </p>
      <ul className="space-y-0.5">
        {supervisors.map(({ threadId }) => {
          const thread = activeThreads.find(({ id }) => id === threadId);
          const runId = thread?.runtime?.activeRunId;
          const ref = scopeThreadRef(environment.environmentId, threadId);
          return (
            <li
              className="min-w-0 [--inline-button-text-align:start] [--inline-button-white-space:normal]"
              key={threadId}
            >
              <InlineButton
                className="max-w-full"
                render={
                  <Link to="/$environmentId/$threadId" params={buildThreadRouteParams(ref)} />
                }
                onClick={onNavigate}
              >
                <span className="min-w-0 wrap-anywhere">
                  {thread ? gt`Supervisor · ${{ title: thread.title }}` : gt`Supervisor`}
                </span>
              </InlineButton>
              {runId ? <span className="break-all">{gt` · Run ${{ runId }}`}</span> : null}
              {thread && providerEntries ? (
                <>
                  {" · "}
                  <ThreadModelUsage
                    environmentId={environment.environmentId}
                    threadId={thread.id}
                    thread={thread}
                    status={thread.runtime?.status}
                    providerEntries={providerEntries}
                  />
                </>
              ) : null}
            </li>
          );
        })}
        {checks.map(({ kind, host, issue, project, since, waitMs, queue, key }) => {
          const label =
            kind === "verify"
              ? gt`Verify running`
              : kind === "landing"
                ? gt`Landing running`
                : gt`Landing waiting`;
          const target = targetLabel(project, issue);
          return (
            <li key={key}>
              <InlineButton
                render={
                  <a
                    href={`${FACTORY_DASHBOARD}/machines#host-${encodeURIComponent(host)}`}
                    target="_blank"
                    rel="noreferrer"
                  />
                }
              >
                {target ? gt`${{ label }} · ${{ issue: target }}` : label}
              </InlineButton>
              {" · "}
              {since === null && waitMs != null ? (
                <span>{formatDuration(waitMs, messages)}</span>
              ) : (
                <HostActivityElapsed
                  environmentId={environment.environmentId}
                  since={since === null ? null : Date.parse(since)}
                  kind={kind === "waiting" ? "wait" : "agent"}
                  compact
                />
              )}
              {queue ? (
                <>
                  {" · "}
                  <InlineButton
                    render={
                      <a href={`${FACTORY_DASHBOARD}/queue`} target="_blank" rel="noreferrer" />
                    }
                  >
                    <HostActivityElapsed
                      environmentId={environment.environmentId}
                      since={Date.parse(queue.enteredAt)}
                      kind="wait"
                      queuePosition={queue.position}
                    />
                  </InlineButton>
                </>
              ) : null}
              {issueUsage(issue, project)}
            </li>
          );
        })}
        {failures.map((failure) => {
          const label = failure.kind === "verify" ? gt`Failed verify` : gt`Failed landing`;
          const target = targetLabel(failure.project, failure.issue);
          const details = [
            failure.durationMs !== undefined ? formatDuration(failure.durationMs, messages) : null,
            failure.failureReason,
            failure.failedCheck,
            failure.scope === "full"
              ? gt`Full check`
              : failure.scope === "delta"
                ? gt`Changed files only`
                : null,
            failure.tree ? gt`tree ${{ tree: failure.tree }}` : null,
          ].filter(Boolean);
          return (
            <li
              className="wrap-anywhere"
              key={`${failure.kind}:${failure.endEventId ?? failure.id ?? failure.at}:${failure.project}:${failure.issue}`}
            >
              <InlineButton
                render={<a href={failureUrl(failure)} target="_blank" rel="noreferrer" />}
              >
                {target ? gt`${{ label }} · ${{ issue: target }}` : label}
              </InlineButton>
              {" · "}
              <time dateTime={failure.at}>
                {formatNumericDateTime(failure.at, timestampFormat)}
              </time>
              {details.length > 0 ? <span>{` · ${details.join(" · ")}`}</span> : null}
              {issueUsage(failure.issue, failure.project)}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function LandingNow({ activity }: { activity: FactoryHostActivity }) {
  const gt = useGT();
  const messages = useMessages();
  const now = useNowSecond();
  const hosts = (activity.fleet?.hosts ?? []).filter(({ agents }) => agents !== 0);
  const running = activity.running ?? [];
  const failure = activity.failures.toSorted((a, b) => b.at.localeCompare(a.at))[0];
  return (
    <div className="space-y-0.5">
      <p>
        <T>Runners</T> · {hosts.reduce((total, { agents }) => total + (agents ?? 0), 0)}
        {hosts.map((h) => ` · ${h.host} ${h.agents ?? "…"}/${h.maxRuns ?? "…"}`)}
      </p>
      {running.map(({ kind, host, project, issue, startedAt }) => (
        <p key={`${kind}:${host}:${project}:${issue}:${startedAt}`}>
          {kind === "verify" ? gt`Verify running` : gt`Landing running`} ·{" "}
          {[targetLabel(project, issue), host].filter(Boolean).join(" · ")} ·{" "}
          <QueueAge since={startedAt} />
        </p>
      ))}
      {failure ? (
        <p>
          <a
            className="text-destructive hover:underline"
            href={failureUrl(failure)}
            target="_blank"
            rel="noreferrer"
          >
            {failure.kind === "verify" ? gt`Failed verify` : gt`Failed landing`}
          </a>{" "}
          ·{" "}
          {[targetLabel(failure.project, failure.issue), failure.host].filter(Boolean).join(" · ")}{" "}
          ·{" "}
          {gt`${{
            age: formatDuration(Math.max(0, now - Date.parse(failure.at)), messages),
          }} ago`}
          {failure.durationMs === undefined
            ? null
            : ` · ${gt`took ${{ duration: formatDuration(failure.durationMs, messages) }}`}`}
        </p>
      ) : null}
    </div>
  );
}

export function MainRed({ activity }: { activity: FactoryHostActivity | null }) {
  const gt = useGT();
  const now = useNowSecond();
  return activity?.fleet?.mainRed?.map(({ project, since }) => (
    <span key={project} className="text-xs font-semibold text-destructive">
      {gt`${{ project }} main red ${{ minutes: Math.max(0, Math.floor((now - Date.parse(since)) / 60_000)) }} min`}
    </span>
  ));
}

export function FleetPanels({
  placement,
  activity,
  environments,
  onNavigate,
}: {
  placement: ReactNode;
  activity: FactoryHostActivity;
  environments: readonly EnvironmentPresentation[];
  onNavigate: () => void;
}) {
  const messages = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const fleet = activity.fleet;
  if (!fleet) return null;
  const r = environments.find((e) => isHost(e, "r"));
  return (
    <div className="text-xs tabular-nums">
      <Tabs.Panel value="capacity">
        <table className="w-full text-left [&_td]:py-2 [&_tr]:border-b">
          <thead className="text-muted-foreground">
            <tr>
              <th>
                <T>Host</T>
              </th>
              <th>
                <T>Agents</T>
              </th>
              <th>
                <T>Verifies</T>
              </th>
              <th>
                <T>Last report</T>
              </th>
            </tr>
          </thead>
          <tbody>
            {fleet.hosts.map((h) => (
              <tr key={h.host}>
                <th>{h.host}</th>
                <td>
                  {h.agents ?? "…"} / {h.maxRuns ?? "…"}
                </td>
                <td>
                  {h.verifies ?? "…"} / {h.slots ?? "…"}
                </td>
                <td>
                  {h.stale ? (
                    <span className="text-destructive">
                      <T>Stale</T> ·{" "}
                    </span>
                  ) : null}
                  <QueueAge since={h.seenAt} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {placement}
      </Tabs.Panel>
      <Tabs.Panel value="landings" className="space-y-2">
        <LandingQueues activity={activity} />
        <p>
          <T>Last hour</T> · {fleet.landed} <T>landed</T> · {fleet.failed} <T>failed</T>
        </p>
        <LandingNow activity={activity} />
        <p className="text-muted-foreground">
          <T>Wait estimates use the last hour’s pace after three successful landings.</T>
        </p>
        {fleet.queues.map((q) => (
          <section key={q.name} className="border-t py-2">
            <h3 className="font-semibold">
              {q.name} · {q.depth ?? "…"}
            </h3>
            {q.batchLimit === undefined ? null : (
              <p className="text-muted-foreground">
                <T>Batch limit</T> {q.batchLimit}
              </p>
            )}
            {q.entries.map((e) => {
              const batch = q.entries.find((leader) => leader.batchPositions?.includes(e.position));
              const verifying = e.verification;
              return (
                <div
                  key={e.position}
                  className={batch ? "border-s-2 border-s-info bg-info/10 py-1 ps-2" : "py-1"}
                >
                  {e.batchPositions ? (
                    <p className="font-semibold">
                      <T>Batch size</T> {e.batchPositions.length} ·{" "}
                      {q.entries
                        .filter((member) => e.batchPositions?.includes(member.position))
                        .map((member) => targetLabel(member.project, member.issue))
                        .join(", ")}
                    </p>
                  ) : null}
                  #{e.position} · {targetLabel(e.project, e.issue)} ·{" "}
                  {verifying?.host ?? e.host ?? "…"} ·{" "}
                  {batch && batch !== e && e.state === "waiting" ? (
                    <>
                      <T>In batch</T> #{batch.position}
                    </>
                  ) : (
                    e.state
                  )}
                  {verifying ? (
                    <>
                      {" "}
                      <QueueAge since={verifying.startedAt} />
                    </>
                  ) : null}
                  <span className="text-muted-foreground">
                    {" "}
                    · <T>Time in queue</T> <QueueAge since={e.enteredAt} />
                    {e.estimateMs === null || batch || e.state !== "waiting" ? null : (
                      <>
                        {" "}
                        · <T>Estimated wait</T> {formatDuration(e.estimateMs, messages)}
                      </>
                    )}
                  </span>
                </div>
              );
            })}
            {q.groups?.map((group) => (
              <p key={group.at} className="mt-1 text-muted-foreground">
                <T>Landed together</T> · <QueueAge since={group.at} /> ·{" "}
                {group.issues.map((i) => targetLabel(i.project, i.issue)).join(", ")}
              </p>
            ))}
          </section>
        ))}
      </Tabs.Panel>
      <Tabs.Panel value="alerts" className="divide-y">
        {!fleet.linksAvailable ? (
          <p>
            <T>Responder thread records unavailable.</T>
          </p>
        ) : null}
        {!fleet.alerts ? (
          <p>
            <T>Alerts unavailable.</T>
          </p>
        ) : fleet.alerts.length === 0 ? (
          <p>
            <T>No production alerts in the last seven days.</T>
          </p>
        ) : (
          fleet.alerts.map((a) => {
            const id = a.threadId;
            return (
              <div
                className="flex flex-wrap items-baseline gap-2 py-2"
                key={id ?? [a.at, a.source, a.host].join(":")}
              >
                <time className="text-muted-foreground" dateTime={a.at}>
                  {formatNumericDateTime(a.at, timestampFormat)}
                </time>
                <span>
                  {a.source} · {a.host}
                </span>
                {id && r ? (
                  <InlineButton
                    render={
                      <Link
                        to="/$environmentId/$threadId"
                        params={buildThreadRouteParams(scopeThreadRef(r.environmentId, id))}
                      />
                    }
                    onClick={onNavigate}
                  >
                    {a.decision === "legacy" ? <T>Earlier thread</T> : <T>Open thread</T>}
                  </InlineButton>
                ) : (
                  <span className="text-muted-foreground">{a.decision}</span>
                )}
              </div>
            );
          })
        )}
      </Tabs.Panel>
    </div>
  );
}
