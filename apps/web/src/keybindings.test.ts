import { assert, describe, it } from "vite-plus/test";
import {
  compileResolvedKeybindingsConfig,
  DEFAULT_RESOLVED_KEYBINDINGS,
} from "@cheche/shared/keybindings";

import {
  type KeybindingCommand,
  type KeybindingShortcut,
  type KeybindingWhenNode,
  type ResolvedKeybindingsConfig,
} from "@cheche/contracts";
import {
  buildKeybindingRows,
  keybindingConflictLabels,
} from "./components/settings/KeybindingsSettings.logic";
import {
  isSidebarToggleShortcut,
  isTerminalFindShortcut,
  resolveChatShortcutCommand,
  resolveShortcutCommand,
  type ShortcutEventLike,
} from "./keybindings";

function event(overrides: Partial<ShortcutEventLike> = {}): ShortcutEventLike {
  return {
    key: "j",
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    ...overrides,
  };
}

describe("terminal find", () => {
  it("keeps shell Ctrl+F and handles only the terminal shortcut on keydown", () => {
    const ctrl = event({ key: "f", ctrlKey: true });
    assert.isFalse(isTerminalFindShortcut(ctrl, "Win32"));
    const find = { ...ctrl, shiftKey: true };
    assert.isTrue(isTerminalFindShortcut(find, "Win32"));
    assert.isTrue(isTerminalFindShortcut(find, "Linux x86_64"));
    assert.isFalse(isTerminalFindShortcut({ ...find, type: "keyup" }, "Win32"));
    assert.isFalse(isTerminalFindShortcut({ ...find, altKey: true }, "Win32"));
    assert.isFalse(isTerminalFindShortcut(find, "MacIntel"));
    assert.isTrue(isTerminalFindShortcut(event({ key: "f", metaKey: true }), "MacIntel"));
  });
});

function modShortcut(
  key: string,
  overrides: Partial<Omit<KeybindingShortcut, "key">> = {},
): KeybindingShortcut {
  return {
    key,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    modKey: true,
    ...overrides,
  };
}

interface TestBinding {
  shortcut: KeybindingShortcut;
  command: KeybindingCommand;
  whenAst?: KeybindingWhenNode;
}

function compile(bindings: TestBinding[]): ResolvedKeybindingsConfig {
  return bindings.map((binding) => ({
    command: binding.command,
    shortcut: binding.shortcut,
    ...(binding.whenAst ? { whenAst: binding.whenAst } : {}),
  }));
}

it("checks draft conflicts against active bindings on the current platform", () => {
  const bindings = compileResolvedKeybindingsConfig([
    { key: "mod++", command: "usage.cost" },
    { key: "mod+u", command: "usage.open" },
    { key: "mod++", command: "usage.limits", when: "false" },
  ]);
  const rows = buildKeybindingRows(bindings, "Win32");
  const commands = rows.map((row) => row.command);
  assert.deepEqual(commands, ["usage.open", "usage.cost", "usage.limits"]);
  const draft = { rowId: "new", key: "ctrl++", when: "" };
  assert.deepEqual(keybindingConflictLabels(rows, draft, "Win32"), ["Usage: Cost"]);
  assert.deepEqual(keybindingConflictLabels(rows, draft, "MacIntel"), []);
});

describe("thread undo shortcut", () => {
  it("leaves native undo alone inside text fields and terminals", () => {
    assert.isNull(
      resolveShortcutCommand(event({ key: "z", ctrlKey: true }), DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "Win32",
        context: { editableFocus: true },
      }),
    );
    assert.isNull(
      resolveShortcutCommand(event({ key: "z", ctrlKey: true }), DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "Win32",
        context: { terminalFocus: true },
      }),
    );
  });
});

describe("resolveChatShortcutCommand", () => {
  it("runs the active environment's script shortcut instead of the primary environment's", () => {
    const primary = compile([{ shortcut: modShortcut("r"), command: "script.setup.run" }]);
    const active = compile([{ shortcut: modShortcut("t"), command: "script.setup.run" }]);

    assert.strictEqual(
      resolveChatShortcutCommand(event({ key: "t", ctrlKey: true }), primary, active, {
        platform: "Linux",
      }),
      "script.setup.run",
    );
    assert.isNull(
      resolveChatShortcutCommand(event({ key: "r", ctrlKey: true }), primary, active, {
        platform: "Linux",
      }),
    );
  });

  it("lets an app shortcut the caller ignores shadow a script bound to the same keys", () => {
    const primary = compile([{ shortcut: modShortcut("k"), command: "commandPalette.toggle" }]);
    const active = compile([{ shortcut: modShortcut("k"), command: "script.setup.run" }]);

    assert.strictEqual(
      resolveChatShortcutCommand(event({ key: "k", ctrlKey: true }), primary, active, {
        platform: "Linux",
        matchCommand: (command) => command === "script.setup.run",
      }),
      "commandPalette.toggle",
    );
  });

  it("keeps app shortcuts on the primary environment when the active environment remaps them", () => {
    const primary = compile([{ shortcut: modShortcut("j"), command: "terminal.toggle" }]);
    const active = compile([{ shortcut: modShortcut("t"), command: "terminal.toggle" }]);

    assert.strictEqual(
      resolveChatShortcutCommand(event({ key: "j", ctrlKey: true }), primary, active, {
        platform: "Linux",
      }),
      "terminal.toggle",
    );
    assert.isNull(
      resolveChatShortcutCommand(event({ key: "t", ctrlKey: true }), primary, active, {
        platform: "Linux",
      }),
    );
  });
});

describe("resolveShortcutCommand", () => {
  it("matches non-Latin layout letters using the physical key code", () => {
    const keybindings = compile([{ shortcut: modShortcut("d"), command: "diff.toggle" }]);

    assert.strictEqual(
      resolveShortcutCommand(event({ key: "в", code: "KeyD", metaKey: true }), keybindings, {
        platform: "MacIntel",
      }),
      "diff.toggle",
    );
  });

  it("ignores the physical key code when the layout types a different Latin letter", () => {
    const keybindings = compile([{ shortcut: modShortcut("d"), command: "diff.toggle" }]);

    assert.isNull(
      resolveShortcutCommand(event({ key: "a", code: "KeyD", metaKey: true }), keybindings, {
        platform: "MacIntel",
      }),
    );
    assert.strictEqual(
      resolveShortcutCommand(event({ key: "d", code: "KeyL", metaKey: true }), keybindings, {
        platform: "MacIntel",
      }),
      "diff.toggle",
    );
  });
});

describe("isSidebarToggleShortcut", () => {
  it("leaves Ctrl+B to a focused terminal, where it is the tmux prefix", () => {
    const ctrlB = event({ key: "b", ctrlKey: true });
    assert.isFalse(
      isSidebarToggleShortcut(ctrlB, DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "Linux",
        context: { terminalFocus: true },
      }),
    );
    assert.isTrue(
      isSidebarToggleShortcut(ctrlB, DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "Linux",
        context: { terminalFocus: false },
      }),
    );
  });
});

describe("composer and pull request shortcuts", () => {
  const altEffortBindings = compileResolvedKeybindingsConfig([
    { key: "mod+alt+e", command: "composer.effort", when: "!terminalFocus" },
  ]);

  it("leaves AltGr text entry alone with a custom Alt binding", () => {
    for (const platform of ["Win32", "Linux"]) {
      const input = event({
        key: "€",
        code: "KeyE",
        ctrlKey: true,
        altKey: true,
        getModifierState: (key) => key === "AltGraph",
      });
      assert.isNull(resolveShortcutCommand(input, altEffortBindings, { platform }));
      assert.strictEqual(
        resolveShortcutCommand({ ...input, getModifierState: () => false }, altEffortBindings, {
          platform,
        }),
        "composer.effort",
      );
    }
  });

  it("reads context only once a binding the caller handles matches the key", () => {
    let reads = 0;
    const readContext = () => {
      reads += 1;
      return { composerFocus: true, editableFocus: true, composerRequiresModifier: true };
    };
    const options = { platform: "MacIntel", readContext };

    assert.isNull(
      resolveShortcutCommand(event({ key: "a" }), DEFAULT_RESOLVED_KEYBINDINGS, options),
    );
    assert.isFalse(
      isSidebarToggleShortcut(
        event({ key: "k", metaKey: true }),
        DEFAULT_RESOLVED_KEYBINDINGS,
        options,
      ),
    );
    assert.strictEqual(reads, 0);

    assert.strictEqual(
      resolveShortcutCommand(
        event({ key: "Enter", metaKey: true, shiftKey: true }),
        DEFAULT_RESOLVED_KEYBINDINGS,
        options,
      ),
      "composer.sendAndNextThread",
    );
    assert.isAbove(reads, 0);
  });
});
