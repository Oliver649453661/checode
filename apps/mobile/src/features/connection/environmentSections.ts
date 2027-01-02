import type { EnvironmentId } from "@cheche/contracts";
import type { RelayClientEnvironmentRecord } from "@cheche/contracts/relay";
import type { ConnectedEnvironmentSummary } from "../../state/remote-runtime-types";

export interface EnvironmentSectionsInput {
  readonly connectedEnvironments: ReadonlyArray<ConnectedEnvironmentSummary>;
  readonly cloudEnvironments: ReadonlyArray<RelayClientEnvironmentRecord> | null;
}

export interface EnvironmentSections {
  readonly localEnvironments: ReadonlyArray<ConnectedEnvironmentSummary>;
  readonly connectedCloudEnvironments: ReadonlyArray<ConnectedEnvironmentSummary>;
  readonly availableCloudEnvironments: ReadonlyArray<RelayClientEnvironmentRecord>;
}

/** A host may offer both a direct and a relay route. Only the Add flow lists missing routes. */
export function registeredEnvironmentIds(
  environments: ReadonlyArray<
    Pick<ConnectedEnvironmentSummary, "environmentId" | "isRelayManaged">
  >,
  relayOnly = false,
): ReadonlySet<EnvironmentId> {
  return new Set(
    environments.flatMap((entry) =>
      relayOnly && !entry.isRelayManaged ? [] : [entry.environmentId],
    ),
  );
}

export function splitEnvironmentSections(input: EnvironmentSectionsInput): EnvironmentSections {
  const savedEnvironmentIds = registeredEnvironmentIds(input.connectedEnvironments);

  return {
    localEnvironments: input.connectedEnvironments.filter(
      (environment) => !environment.isRelayManaged,
    ),
    connectedCloudEnvironments: input.connectedEnvironments.filter(
      (environment) => environment.isRelayManaged,
    ),
    availableCloudEnvironments: (input.cloudEnvironments ?? []).filter(
      (environment) => !savedEnvironmentIds.has(environment.environmentId),
    ),
  };
}
