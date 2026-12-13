import { beforeEach, expect, it, vi } from "vite-plus/test";

const loadPreferences = vi.hoisted(() =>
  vi.fn<() => Promise<{ connectionTracesEnabled?: boolean }>>(),
);
vi.mock("../../persistence/imperative", () => ({ loadPreferences }));

beforeEach(() => {
  vi.resetModules();
  loadPreferences.mockReset();
});

it.each([false, true, undefined])(
  "keeps traces off until the saved choice loads (%s)",
  async (saved) => {
    const gate = await import("./diagnosticsSetting");
    expect(gate.connectionTracesEnabled()).toBe(false);
    expect(loadPreferences).not.toHaveBeenCalled();
    loadPreferences.mockResolvedValue(
      saved === undefined ? {} : { connectionTracesEnabled: saved },
    );
    await gate.loadConnectionTracesSetting();
    expect(gate.connectionTracesEnabled()).toBe(saved !== false);
    expect(loadPreferences).toHaveBeenCalledTimes(1);
  },
);

it("does not replace a user's opt-out with a late startup read", async () => {
  const gate = await import("./diagnosticsSetting");
  const pending = Promise.withResolvers<{ connectionTracesEnabled: boolean }>();
  loadPreferences.mockReturnValue(pending.promise);
  const loaded = gate.loadConnectionTracesSetting();
  await vi.waitFor(() => expect(loadPreferences).toHaveBeenCalledOnce());
  gate.setConnectionTracesEnabled(false);
  pending.resolve({ connectionTracesEnabled: true });
  await loaded;
  expect(gate.connectionTracesEnabled()).toBe(false);
});
