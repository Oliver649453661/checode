// Start off until the saved connection-traces preference loads.
let sending = false;
let changedSinceLoad = false;

export const connectionTracesEnabled = () => sending;
export function setConnectionTracesEnabled(enabled: boolean): void {
  changedSinceLoad = true;
  sending = enabled;
}

// Persistence builds the runtime, which imports this module for its trace gate.
// Reading at module evaluation time can see a half-initialized preferences API.
export async function loadConnectionTracesSetting() {
  if (changedSinceLoad) return;
  try {
    const { loadPreferences } = await import("../../persistence/imperative");
    const preferences = await loadPreferences();
    if (!changedSinceLoad) sending = preferences.connectionTracesEnabled !== false;
  } catch (error) {
    console.warn("[tracing] could not read the connection traces setting", error);
  }
}
