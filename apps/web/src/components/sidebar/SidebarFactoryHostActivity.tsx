import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { AuthDiagnosticsReadScope, type FactoryHostActivity } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";

import { useClientSettings } from "../../hooks/useSettings";
import type { EnvironmentPresentation } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { buildThreadRouteParams } from "../../threadRoutes";
import { formatNumericDateTime } from "../../timestampFormat";
import { InlineButton } from "../ui/button";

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

function failureUrl(failure: FactoryHostActivity["failures"][number]) {
  if (failure.kind === "verify" && failure.id !== null) {
    return `${FACTORY_DASHBOARD}/verify/${encodeURIComponent(failure.id)}`;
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

export function FactoryHostActivityRows({
  activity,
  environment,
  activeThreads,
  onNavigate,
}: {
  activity: FactoryHostActivity;
  environment: EnvironmentPresentation;
  activeThreads: ReadonlyArray<EnvironmentThreadShell>;
  onNavigate: () => void;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const supervisors = activity.supervisors.filter(({ host }) =>
    isHost(environment, normalizedHost(host)),
  );
  const failures = activity.failures.filter(({ host }) =>
    isHost(environment, normalizedHost(host)),
  );
  const running = (activity.running ?? []).filter(({ host }) =>
    isHost(environment, normalizedHost(host)),
  );
  if (supervisors.length === 0 && running.length === 0 && failures.length === 0) return null;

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
            </li>
          );
        })}
        {running.map(({ kind, host, issue, project, startedAt }) => {
          const label = kind === "verify" ? gt`Verify running` : gt`Landing running`;
          const issueLabel = issue === null ? null : `${project ?? ""} #${issue}`.trim();
          return (
            <li key={`${kind}:${startedAt}:${project}:${issue}`}>
              <InlineButton
                render={
                  <a
                    href={`${FACTORY_DASHBOARD}/machines#host-${encodeURIComponent(host)}`}
                    target="_blank"
                    rel="noreferrer"
                  />
                }
              >
                {issueLabel ? gt`${{ label }} · ${{ issue: issueLabel }}` : label}
              </InlineButton>
              {" · "}
              <time dateTime={startedAt}>{formatNumericDateTime(startedAt, timestampFormat)}</time>
            </li>
          );
        })}
        {failures.map((failure) => {
          const label = failure.kind === "verify" ? gt`Failed verify` : gt`Failed landing`;
          const issue =
            failure.issue === null ? null : `${failure.project ?? ""} #${failure.issue}`.trim();
          return (
            <li
              key={`${failure.kind}:${failure.id ?? failure.at}:${failure.project}:${failure.issue}`}
            >
              <InlineButton
                render={<a href={failureUrl(failure)} target="_blank" rel="noreferrer" />}
              >
                {issue ? gt`${{ label }} · ${{ issue }}` : label}
              </InlineButton>
              {" · "}
              <time dateTime={failure.at}>
                {formatNumericDateTime(failure.at, timestampFormat)}
              </time>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
