import { createTerminalEnvironmentAtoms } from "@cheche/client-runtime/state/terminal";

import { connectionAtomRuntime } from "../connection/runtime";

// Bound retained terminal buffers on mobile (up to ~10 sessions vs 64 on desktop) to cap Hermes heap.
export const terminalEnvironment = createTerminalEnvironmentAtoms(connectionAtomRuntime, {
  maxCachedBuffers: 10,
});
