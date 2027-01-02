import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@cheche/client-runtime/environment";
import { canForkProjectedAssistantItem } from "@cheche/client-runtime/state/thread-workflows";
import type { EnvironmentId, OrchestrationV2ProjectedTurnItem } from "@cheche/contracts";

import { environmentThreadDetails } from "./threads";

/** A finished reply only needs its original session's capability, never the streaming text. */
export function useCanForkResponse(
  environmentId: EnvironmentId,
  projectedItem: OrchestrationV2ProjectedTurnItem,
) {
  const source = scopeThreadRef(environmentId, projectedItem.sourceThreadId);
  return useAtomValue(environmentThreadDetails.quietThreadAtom(source), (thread) => {
    const projection = thread?.projection;
    const provider = projection?.providerThreads.find(
      (entry) => entry.id === projectedItem.item.providerThreadId,
    );
    const capabilities = projection?.providerSessions.find(
      (entry) => entry.id === provider?.providerSessionId,
    )?.capabilities;
    return canForkProjectedAssistantItem({ projectedItem, capabilities });
  });
}
