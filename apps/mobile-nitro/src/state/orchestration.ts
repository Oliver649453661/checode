import { createOrchestrationEnvironmentAtoms } from "@cheche/client-runtime/state/orchestration";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { environmentShell } from "./environments.ts";

/** Shared queries for full work output, thread search and archived thread snapshots. */
export const orchestrationEnvironment = createOrchestrationEnvironmentAtoms(connectionAtomRuntime, {
  shellState: environmentShell.stateValueAtom,
});
