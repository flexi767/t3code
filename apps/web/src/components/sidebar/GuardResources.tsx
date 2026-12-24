import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { AuthEnvironmentMaintainScope } from "@t3tools/contracts/auth";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type FactoryHostSettings } from "@t3tools/contracts/rpc";
import { type MemoryGuardSnapshot } from "@t3tools/contracts/resourceTelemetry";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";
import { useState } from "react";
import { useNowSecond } from "../../hooks/useNowSecond";
import type { EnvironmentPresentation } from "../../state/environments";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button, InlineButton } from "../ui/button";
import { Input } from "../ui/input";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const fleet = Atom.make((get) =>
  [...get(environmentPresentations.presentationsAtom)].flatMap(([environmentId, env]) => {
    if (env.connection.phase !== "connected") return [];
    const snapshot = AsyncResult.getOrElse(
      get(serverEnvironment.liveHostResources({ environmentId, input: {} })),
      () => null,
    );
    const guard = snapshot?.memoryGuard;
    return guard
      ? [{ environmentId, host: guard.resources?.host ?? environmentId.toLowerCase(), guard }]
      : [];
  }),
);

export function GuardNotice({ expanded = false }: { expanded?: boolean }) {
  const gt = useGT();
  const now = useNowSecond();
  const notices = useAtomValue(fleet).flatMap(({ environmentId, host, guard }) => {
    const time = toServerClock(environmentId, now) / 1000;
    const event = guard.events.findLast((e) => e.action === "TERM" || e.action === "KILL");
    const incident = guard.resources?.incidents.at(-1);
    const reason =
      time - guard.time > 45
        ? gt`Stale`
        : !guard.enforcing
          ? gt`Observation only`
          : guard.resources?.diskRisk
            ? gt`Low disk space`
            : event && time - event.time < 3600
              ? event.action + " " + event.name
              : incident && time - incident.time < 3600
                ? incident.kind + " " + incident.detail
                : null;
    return reason ? [host.toUpperCase() + " · " + reason] : [];
  });
  return notices.length ? (
    <span
      role="alert"
      className={
        expanded
          ? "flex items-center gap-1.5 text-destructive"
          : "pointer-events-none absolute -top-1.5 -right-1.5 rounded-full bg-sidebar text-destructive"
      }
    >
      <TriangleAlertIcon className={expanded ? "size-4 shrink-0" : "size-3"} />
      <span className={expanded ? "text-2xs" : "sr-only"}>{notices.join(", ")}</span>
    </span>
  ) : null;
}

export function Placement({
  settings,
  environments,
  running,
}: {
  settings: FactoryHostSettings | undefined;
  environments: readonly EnvironmentPresentation[];
  running: ReadonlyMap<EnvironmentId, number>;
}) {
  const gt = useGT();
  const now = useNowSecond();
  const hosts = useAtomValue(fleet);
  const reports = new Map(hosts.map((h, index) => [h.environmentId, { ...h, index }]));
  return (
    <section className="mt-4 space-y-2">
      <h3 className="font-semibold">{gt`Placement preview`}</h3>
      <p className="text-muted-foreground">{gt`Estimated best host for one more task. Factory makes the final assignment.`}</p>
      <div className="grid gap-4 @3xl:grid-cols-3">
        {["caria", "factory", "rawrust"].map((project) => {
          const choices = environments
            .map(({ environmentId, label, connection }) => {
              const sample = reports.get(environmentId);
              const host = sample?.host ?? label.trim().toLowerCase();
              const guard = sample?.guard;
              const config = settings?.[host];
              const row = { environmentId, host, index: sample?.index ?? hosts.length };
              const excluded = (reason: string) => ({ ...row, reason, score: 0 });
              if (connection.phase !== "connected") return excluded(gt`Disconnected`);
              if (project === "rawrust" && host !== "m3" && host !== "m5")
                return excluded(gt`M3 or M5 only`);
              if (!config) return excluded(gt`Host settings unavailable`);
              if (config.drain) return excluded(gt`Draining`);
              if (!guard) return excluded(gt`No memory guard report`);
              const age = toServerClock(environmentId, now) / 1000 - guard.time;
              if (age < 0 || age > 45) return excluded(gt`Invalid or stale report`);
              if (!guard.enforcing) return excluded(gt`Memory guard not enforcing`);
              if (guard.pressureHold) return excluded(gt`Memory pressure`);
              if (guard.resources?.diskRisk) return excluded(gt`Low disk space`);
              const plan = guard.resources?.projects[project];
              if (!plan) return excluded(gt`No project estimate`);
              if (!plan.slots) return excluded(gt`Insufficient memory`);
              const room = Math.min(plan.slots, config.maxRuns - (running.get(environmentId) ?? 0));
              if (room <= 0) return excluded(gt`Agent limit reached`);
              const cpu = guard.resources?.cpu ?? 100;
              return {
                ...row,
                score: room * (101 - Math.min(100, cpu)),
                reason: gt`Free slots ${{ room }} · ${{ cpu }}% CPU`,
              };
            })
            .sort((a, b) => b.score - a.score || a.index - b.index);
          const first = choices[0];
          return (
            <div key={project}>
              <h4 className="mb-1 font-medium">
                {project} → {first?.score ? first.host.toUpperCase() : gt`No eligible host`}
              </h4>
              {choices.map(({ environmentId, host, reason, score }) => (
                <div
                  key={environmentId}
                  className="flex items-baseline gap-2 border-t border-border/60 py-1 text-2xs"
                >
                  <span className="w-6 shrink-0 font-medium">{host.toUpperCase()}</span>
                  <span className="text-muted-foreground">{reason}</span>
                  {score > 0 ? (
                    <span className="ms-auto">{gt`Score ${{ score: Math.round(score) }}`}</span>
                  ) : null}
                </div>
              ))}
            </div>
          );
        })}
      </div>
    </section>
  );
}

type Stats = NonNullable<MemoryGuardSnapshot["resources"]>;
const gib = (kib: number) => (kib / 1048576).toFixed(1);
export function ResourceHistory({
  stats,
  config,
}: {
  stats: Stats;
  config: FactoryHostSettings[string] | undefined;
}) {
  const gt = useGT();
  const [days, setDays] = useState(1);
  const data =
    days === 1
      ? stats.hourly
      : stats.daily.filter((p) => p.at > (stats.daily.at(-1)?.at ?? 0) - days * 86400);
  const workers = Math.min(
    stats.workers,
    config?.workerTokens ?? stats.workers,
    Math.floor((config?.testMemoryMb ?? Number.MAX_SAFE_INTEGER) / Math.max(1, stats.workerMib)),
  );
  return (
    <>
      <div className="flex items-center gap-2">
        <strong>{gt`Resource history`}</strong>
        {[1, 7, 30].map((n) => (
          <InlineButton key={n} aria-pressed={days === n} onClick={() => setDays(n)}>
            {n === 1 ? "24h" : n + "d"}
          </InlineButton>
        ))}
      </div>
      {(["cpu", "ram", "swap", "free"] as const).map((metric) => {
        const unit = metric === "cpu" ? "%" : " GiB";
        const format = (n: number | null) =>
          n === null ? "·" : (metric === "cpu" ? n : gib(n)) + unit;
        const max = Math.max(1, ...data.map((p) => p[metric] ?? 0));
        return (
          <div key={metric} className="grid grid-cols-[6rem_1fr_5rem] items-center gap-2">
            <span>{metric === "free" ? gt`Disk free` : metric.toUpperCase()}</span>
            <div className="flex h-5 items-end gap-px">
              {data.map((p) => {
                const value = p[metric];
                return (
                  <SharedTooltipTrigger
                    key={p.at}
                    label={
                      new Date(p.at * 1000).toLocaleString(undefined, { timeZone: "UTC" }) +
                      " UTC · " +
                      format(value)
                    }
                    render={
                      <div
                        className="flex-1 rounded-t-sm bg-primary/60"
                        style={{
                          height: value === null ? 0 : Math.max(4, (value / max) * 100) + "%",
                        }}
                      />
                    }
                  />
                );
              })}
            </div>
            <span className="text-right">{format(data.at(-1)?.[metric] ?? null)}</span>
          </div>
        );
      })}
      {stats.diskRisk ? (
        <strong className="text-destructive">
          {gt`Low disk space`} · {stats.diskHours === null ? "·" : "≈ " + stats.diskHours + "h"}
        </strong>
      ) : null}
      <strong>
        {stats.enforceBudgets ? gt`Enforcing` : gt`Observation only`} · {gt`Test workers`} {workers}{" "}
        · {stats.workerMib} MiB
      </strong>
      <div className="grid grid-cols-[1fr_auto_auto_auto] gap-x-3">
        <span>GiB</span>
        <span>{gt`Used / budget`}</span>
        <span>p90 · n</span>
        <span>{gt`Slots`}</span>
        {Object.entries(stats.projects).map(([name, p]) => (
          <div key={name} className="contents">
            <span>{name}</span>
            <span>
              {gib(p.used)} / {gib(p.budget)}
            </span>
            <span>
              {p.count < 5 ? "≈ " : ""}
              {gib(p.estimate)} · {p.count}
            </span>
            <span>{p.slots}</span>
          </div>
        ))}
      </div>
      {stats.incidents.length ? (
        <div className="max-h-24 overflow-auto text-destructive">
          {stats.incidents.toReversed().map((e) => (
            <p key={e.time + "-" + e.kind + "-" + e.detail}>
              {new Date(e.time * 1000).toLocaleString()} · {e.kind} · {e.detail}
            </p>
          ))}
        </div>
      ) : null}
    </>
  );
}

export function GrantEditor({
  environmentId,
  base,
}: {
  environmentId: EnvironmentId;
  base: number;
}) {
  const gt = useGT();
  const canWrite = useEnvironmentScope(environmentId, AuthEnvironmentMaintainScope);
  const run = useAtomCommand(serverEnvironment.setFactoryHostSetting);
  const [target, setTarget] = useState("");
  const [limit, setLimit] = useState(String(base + 4));
  const [minutes, setMinutes] = useState("60");
  const [status, setStatus] = useState<"pending" | "ok" | "failed" | null>(null);
  if (!canWrite) return null;
  const submit = async (remove: boolean) => {
    setStatus("pending");
    const result = await run({
      environmentId,
      input: {
        setting: "memoryException",
        target: target.trim(),
        gib: remove ? 0 : Number(limit),
        minutes: remove ? 0 : Number(minutes),
      },
    });
    setStatus(result._tag === "Success" && result.value !== null ? "ok" : "failed");
  };
  return (
    <details>
      <summary className="cursor-pointer">{gt`Temporary exception`}</summary>
      <div className="grid grid-cols-[2fr_1fr_1fr] gap-1">
        <label>
          {gt`Project`} / PID
          <Input
            size="sm"
            placeholder="dev/rawrust"
            value={target}
            onChange={(e) => setTarget(e.target.value)}
          />
        </label>
        <label>
          GiB
          <Input
            size="sm"
            type="number"
            min={base + 1}
            max={4096}
            value={limit}
            onChange={(e) => setLimit(e.target.value)}
          />
        </label>
        <label>
          min
          <Input
            size="sm"
            type="number"
            min={1}
            max={1440}
            value={minutes}
            onChange={(e) => setMinutes(e.target.value)}
          />
        </label>
      </div>
      <div className="mt-1 flex gap-2">
        <Button
          size="compact"
          disabled={
            !target.trim() ||
            status === "pending" ||
            Number(limit) <= base ||
            Number(minutes) < 1 ||
            Number(minutes) > 1440
          }
          onClick={() => void submit(false)}
        >{gt`Grant or extend`}</Button>
        <Button
          variant="outline"
          size="compact"
          disabled={!target.trim() || status === "pending"}
          onClick={() => void submit(true)}
        >{gt`Revoke`}</Button>
        <span role="status">
          {status === "ok" ? gt`Saved` : status === "failed" ? gt`Failed` : null}
        </span>
      </div>
    </details>
  );
}
