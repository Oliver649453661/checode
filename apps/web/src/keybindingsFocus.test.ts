import { describe, expect, it, vi } from "vite-plus/test";
import type { KeybindingCommand } from "@cheche/contracts";
import { compileResolvedKeybindingsConfig } from "@cheche/shared/keybindings";
import { resolveShortcutCommand } from "./keybindings";
import * as editableFocus from "./lib/editableFocus";

function setupFocus() {
  const editor = new EventTarget();
  const other = new EventTarget();
  vi.stubGlobal("document", { activeElement: editor });
  const focus = vi
    .spyOn(editableFocus, "isEditableFocused")
    .mockImplementation((target) => target === editor);
  return {
    editor,
    other,
    [Symbol.dispose]() {
      focus.mockRestore();
      vi.unstubAllGlobals();
    },
  };
}

function keydown(target?: EventTarget) {
  return {
    key: "k",
    ctrlKey: true,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    ...(target ? { target } : {}),
  };
}

function bindings(command: KeybindingCommand, when = "!editableFocus") {
  return compileResolvedKeybindingsConfig([{ key: "mod+k", command, when }]);
}

describe("editable shortcut conditions", () => {
  it("honors !editableFocus without a caller-provided focus context", () => {
    using focus = setupFocus();
    const rules = bindings("commandPalette.toggle");

    expect(
      resolveShortcutCommand(keydown(focus.editor), rules, {
        platform: "Linux",
        context: { terminalFocus: false },
      }),
    ).toBeNull();
    expect(resolveShortcutCommand(keydown(focus.other), rules, { platform: "Linux" })).toBe(
      "commandPalette.toggle",
    );
  });

  it("keeps shortcuts without an editable-focus condition active while editing", () => {
    using focus = setupFocus();
    expect(
      resolveShortcutCommand(keydown(focus.editor), bindings("commandPalette.toggle", "true"), {
        platform: "Linux",
      }),
    ).toBe("commandPalette.toggle");
  });
});
