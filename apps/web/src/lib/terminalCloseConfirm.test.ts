import { DEFAULT_CLIENT_SETTINGS } from "@cheche/contracts/settings";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { confirmDialogsFor, resetConfirmDialogForTests } from "~/confirmDialog";
import { __resetClientSettingsPersistenceForTests } from "~/hooks/useSettings";
import { confirmTerminalClose, isTerminalCloseConfirmPending } from "./terminalCloseConfirm";

let confirmTerminalCloseSetting = true;

describe("terminal close confirmation", () => {
  beforeEach(() => {
    confirmTerminalCloseSetting = true;
    __resetClientSettingsPersistenceForTests();
    vi.stubGlobal(
      "window",
      Object.assign(new EventTarget(), {
        closed: false,
        desktopBridge: {
          getClientSettings: async () => ({
            ...DEFAULT_CLIENT_SETTINGS,
            confirmTerminalClose: confirmTerminalCloseSetting,
          }),
          setClientSettings: async () => undefined,
        },
      }),
    );
  });

  afterEach(() => {
    resetConfirmDialogForTests();
    vi.unstubAllGlobals();
  });

  it("closes single and multiple terminals immediately when confirmation is disabled", async () => {
    const view = window;
    const queue = confirmDialogsFor(view);
    const prompts: string[] = [];
    const unsubscribe = queue.subscribe(() => {
      const state = queue.read();
      if (state.status === "confirming") {
        prompts.push(state.message);
        queue.respond(state, false);
      }
    });
    try {
      confirmTerminalCloseSetting = false;
      await expect(confirmTerminalClose(["Terminal 1"], view)).resolves.toBe(true);
      await expect(confirmTerminalClose(["Terminal 1", "Terminal 2"], view)).resolves.toBe(true);
      expect(prompts).toEqual([]);
      expect(isTerminalCloseConfirmPending(view)).toBe(false);

      __resetClientSettingsPersistenceForTests();
      confirmTerminalCloseSetting = true;
      await expect(confirmTerminalClose(["Terminal 1"], view)).resolves.toBe(false);
      expect(prompts).toHaveLength(1);
    } finally {
      unsubscribe();
    }
  });
});
