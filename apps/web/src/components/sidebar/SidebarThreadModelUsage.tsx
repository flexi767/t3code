import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { formatModelSlugName } from "@t3tools/shared/model";

import { compactSessionModel } from "../../lib/sessionLabels";
import { shouldShowInstanceBadge } from "../../providerInstances";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { getTriggerDisplayModelName } from "../chat/providerIconUtils";
import { SessionUsageBadge } from "./SessionUsageBadge";
import type { SidebarProviderEntry } from "./SidebarThreadRow";

type ProviderEntries = ReadonlyMap<string, SidebarProviderEntry>;

export function ThreadModelUsage({
  environmentId,
  threadId,
  thread,
  status,
  providerEntries,
}: {
  environmentId: EnvironmentId;
  threadId: EnvironmentThreadShell["id"];
  thread: EnvironmentThreadShell | undefined;
  status: string | undefined;
  providerEntries: ProviderEntries;
}) {
  const selection = thread?.modelSelection;
  const providerEntry =
    selection && providerEntries.get(thread?.runtime?.providerInstanceId ?? selection.instanceId);
  const selectedModel = providerEntry?.models.find((model) => model.slug === selection?.model);
  const modelLabel = selectedModel
    ? getTriggerDisplayModelName(selectedModel, providerEntry?.driverKind)
    : selection && formatModelSlugName(selection.model);
  return (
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
  );
}
