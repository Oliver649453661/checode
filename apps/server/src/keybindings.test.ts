import { KeybindingRule, KeybindingsConfig, KeybindingsConfigError } from "@cheche/contracts";
import * as SharedKeybindings from "@cheche/shared/keybindings";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { assertFailure } from "@effect/vitest/utils";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "./config.ts";
import * as Keybindings from "./keybindings.ts";

const KeybindingsConfigJson = Schema.fromJsonString(KeybindingsConfig);
const encodeKeybindingsConfigJson = Schema.encodeEffect(KeybindingsConfigJson);
const decodeKeybindingsConfigJson = Schema.decodeUnknownEffect(KeybindingsConfigJson);
const layerKeybindings = () =>
  Keybindings.layer.pipe(
    Layer.provideMerge(
      Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "checode-keybindings-test-" })),
    ),
  );

const toDetailResult = <A, R>(effect: Effect.Effect<A, KeybindingsConfigError, R>) =>
  effect.pipe(
    Effect.mapError((error) => error.detail),
    Effect.result,
  );

const writeConfig = (configPath: string, rules: readonly KeybindingRule[]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(path.dirname(configPath), { recursive: true });
    yield* fs.writeFileString(configPath, yield* encodeKeybindingsConfigJson(rules));
  });

const readConfig = (configPath: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* decodeKeybindingsConfigJson(yield* fs.readFileString(configPath));
  });

it.layer(NodeServices.layer)("keybindings", (it) => {
  it.effect("parses shortcuts including plus and space and compiles when AST", () =>
    Effect.sync(() => {
      assert.deepEqual(SharedKeybindings.parseKeybindingShortcut("mod++"), {
        key: "+",
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        modKey: true,
      });
      assert.deepEqual(SharedKeybindings.parseKeybindingShortcut(" mod + shift + k "), {
        key: "k",
        metaKey: false,
        ctrlKey: false,
        shiftKey: true,
        altKey: false,
        modKey: true,
      });
      assert.strictEqual(SharedKeybindings.parseKeybindingShortcut("mod+space")?.key, " ");
      assert.deepEqual(
        SharedKeybindings.compileResolvedKeybindingRule({
          key: "mod+d",
          command: "terminal.split",
          when: "terminalOpen && !terminalFocus",
        })?.whenAst,
        {
          type: "and",
          left: { type: "identifier", name: "terminalOpen" },
          right: { type: "not", node: { type: "identifier", name: "terminalFocus" } },
        },
      );
    }),
  );

  it.effect("falls back to defaults on malformed config and refuses to overwrite it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const keybindings = yield* Keybindings.Keybindings;
      yield* fs.writeFileString(keybindingsConfigPath, "{ not-json");

      const state = yield* keybindings.loadConfigState;
      assert.deepEqual(
        state.keybindings,
        SharedKeybindings.compileResolvedKeybindingsConfig(SharedKeybindings.DEFAULT_KEYBINDINGS),
      );
      assert.deepEqual(
        state.issues.map((issue) => issue.kind),
        ["keybindings.malformed-config"],
      );

      const result = yield* keybindings
        .upsertKeybindingRule({ key: "mod+shift+r", command: "script.run-tests.run" })
        .pipe(toDetailResult);
      assertFailure(result, "expected JSON array");
      assert.equal(yield* fs.readFileString(keybindingsConfigPath), "{ not-json");
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("ignores invalid entries in runtime and reports their indices", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      yield* fs.writeFileString(
        keybindingsConfigPath,
        JSON.stringify([
          { key: "mod+j", command: "terminal.toggle" },
          { key: "mod+shift+d+o", command: "terminal.new" },
          { key: "mod+x", command: "invalid.command" },
          { key: "mod+", command: "sidebar.toggle" },
          { key: "mod+a+++", command: "sidebar.toggle" },
          { key: "mod+shift k", command: "commandPalette.toggle" },
        ]),
      );

      const state = yield* (yield* Keybindings.Keybindings).loadConfigState;
      assert.isTrue(state.keybindings.some((entry) => entry.command === "terminal.toggle"));
      assert.isFalse(
        state.keybindings.some((entry) => String(entry.command) === "invalid.command"),
      );
      assert.deepEqual(
        state.issues.map((issue) => issue.kind === "keybindings.invalid-entry" && issue.index),
        [1, 2, 3, 4, 5],
      );
      assert.deepEqual(
        state.keybindings
          .filter((entry) => entry.command === "commandPalette.toggle")
          .map((entry) => entry.shortcut.key),
        ["k"],
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect(
    "upserts missing defaults without overriding existing commands or conflicting shortcuts",
    () => {
      const messages: string[] = [];
      const logger = Logger.make(({ message }) => void messages.push(String(message)));

      return Effect.gen(function* () {
        const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
        const keybindings = yield* Keybindings.Keybindings;
        yield* writeConfig(keybindingsConfigPath, [
          { key: "mod+shift+y", command: "sidebar.toggle" },
          { key: "mod+j", command: "script.custom-action.run" },
        ]);
        yield* keybindings.syncDefaultKeybindingsOnStartup;

        const persisted = yield* readConfig(keybindingsConfigPath);
        assert.isFalse(
          persisted.some((entry) => entry.command === "terminal.toggle" && entry.key === "mod+j"),
        );
        assert.isTrue(
          persisted.some(
            (entry) => entry.command === "sidebar.toggle" && entry.key === "mod+shift+y",
          ),
        );
        assert.isTrue(persisted.some((entry) => entry.command === "script.custom-action.run"));
        assert.isTrue(messages.some((message) => message.includes("shortcut conflict")));
      }).pipe(
        Effect.provide(
          Layer.mergeAll(layerKeybindings(), Logger.layer([logger], { mergeWithExisting: false })),
        ),
      );
    },
  );

  it.effect("appends, replaces, and removes only the targeted custom rule", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const keybindings = yield* Keybindings.Keybindings;
      const view = () =>
        readConfig(keybindingsConfigPath).pipe(
          Effect.map((rules) => rules.map(({ key, command }) => ({ key, command }))),
        );
      yield* writeConfig(keybindingsConfigPath, [
        { key: "mod+r", command: "script.run-tests.run" },
      ]);
      yield* keybindings.upsertKeybindingRule({
        key: "mod+shift+r",
        command: "script.run-tests.run",
      });
      assert.deepEqual(yield* view(), [
        { key: "mod+r", command: "script.run-tests.run" },
        { key: "mod+shift+r", command: "script.run-tests.run" },
      ]);
      yield* keybindings.upsertKeybindingRule({
        key: "mod+alt+r",
        command: "script.run-tests.run",
        replace: { key: "mod+r", command: "script.run-tests.run" },
      });
      assert.deepEqual(yield* view(), [
        { key: "mod+shift+r", command: "script.run-tests.run" },
        { key: "mod+alt+r", command: "script.run-tests.run" },
      ]);
      yield* keybindings.removeKeybindingRule({
        key: "mod+alt+r",
        command: "script.run-tests.run",
      });
      assert.deepEqual(yield* view(), [{ key: "mod+shift+r", command: "script.run-tests.run" }]);
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("preserves sibling shortcuts when editing an inherited shortcut", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const keybindings = yield* Keybindings.Keybindings;
      const target = { key: "mod+shift+o", command: "chat.new", when: "!terminalFocus" } as const;
      const sibling = { ...target, key: "mod+n" };
      const unrelated = { ...sibling, command: "threadPanel.toggle" } as const;
      yield* writeConfig(keybindingsConfigPath, [unrelated]);

      const replacement = { ...target, key: "f8" };
      const saved = yield* keybindings.upsertKeybindingRule({
        ...replacement,
        replace: { ...target, key: "Shift+Mod+O", when: "!(terminalFocus)" },
      });
      const relevant = (rule: (typeof saved.keybindings)[number]) =>
        rule.command === target.command || rule.command === unrelated.command;
      const expected = SharedKeybindings.compileResolvedKeybindingsConfig([
        sibling,
        unrelated,
        replacement,
      ]);
      assert.deepEqual(saved.keybindings.filter(relevant), expected);

      yield* keybindings.syncDefaultKeybindingsOnStartup;
      assert.deepEqual((yield* keybindings.getSnapshot).keybindings.filter(relevant), expected);
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("adds desktop thread traversal once and respects an occupied Ctrl+Tab", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const custom = { key: "ctrl+tab", command: "chat.new", when: "isDesktop" } as const;
      const previous = {
        key: "ctrl+shift+tab",
        command: "thread.previous",
        when: "isDesktop",
      } as const;
      yield* writeConfig(keybindingsConfigPath, [
        { key: "mod+shift+]", command: "thread.next" },
        { key: "mod+shift+[", command: "thread.previous" },
        custom,
      ]);
      const bindings = yield* Keybindings.Keybindings;
      yield* bindings.syncDefaultKeybindingsOnStartup;
      const persisted = yield* readConfig(keybindingsConfigPath);
      assert.deepEqual(
        persisted.filter((rule) => rule.key.endsWith("+tab")),
        [previous, custom],
      );
      yield* writeConfig(
        keybindingsConfigPath,
        persisted.filter((rule) => rule.key !== previous.key),
      );
      yield* bindings.syncDefaultKeybindingsOnStartup;
      assert.deepEqual(
        (yield* readConfig(keybindingsConfigPath)).filter((rule) => rule.key.endsWith("+tab")),
        [custom],
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("unassigns a shortcut without restoring it on startup and can reassign it", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      yield* writeConfig(keybindingsConfigPath, []);
      const keybindings = yield* Keybindings.Keybindings;
      const target = SharedKeybindings.DEFAULT_KEYBINDINGS.find(
        (rule) => rule.command === "composer.sendBackground",
      )!;
      const siblings = SharedKeybindings.DEFAULT_KEYBINDINGS.filter(
        (rule) => rule.command === target.command && rule !== target,
      );
      const removed = yield* keybindings.upsertKeybindingRule({
        ...target,
        when: "false",
        replace: target,
      });
      const expected = SharedKeybindings.compileResolvedKeybindingsConfig([
        ...siblings,
        { ...target, when: "false" },
      ]);
      assert.deepEqual(
        removed.keybindings.filter((rule) => rule.command === target.command),
        expected,
      );
      yield* keybindings.syncDefaultKeybindingsOnStartup;
      assert.deepEqual(
        (yield* keybindings.getSnapshot).keybindings.filter(
          (rule) => rule.command === target.command,
        ),
        expected,
      );
      const restored = yield* keybindings.upsertKeybindingRule({
        ...target,
        replace: { ...target, when: "false" },
      });
      assert.deepEqual(
        restored.keybindings.filter((rule) => rule.command === target.command),
        SharedKeybindings.compileResolvedKeybindingsConfig([...siblings, target]),
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("keeps undecodable entries when editing other keybindings", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const futureCommand = { key: "mod+shift+k", command: "command.from-a-newer-build" };
      const badShortcut = { key: "mod+shift+d+o", command: "terminal.new" };
      yield* fs.writeFileString(
        keybindingsConfigPath,
        JSON.stringify([
          { key: "mod+r", command: "script.run-tests.run" },
          futureCommand,
          badShortcut,
        ]),
      );
      const keybindings = yield* Keybindings.Keybindings;
      const persisted = Effect.map(fs.readFileString(keybindingsConfigPath), JSON.parse);

      const saved = yield* keybindings.upsertKeybindingRule({
        key: "mod+shift+r",
        command: "script.run-tests.run",
      });
      assert.equal(saved.issues.length, 2);
      assert.deepEqual(yield* persisted, [
        { key: "mod+r", command: "script.run-tests.run" },
        futureCommand,
        badShortcut,
        { key: "mod+shift+r", command: "script.run-tests.run" },
      ]);

      const removed = yield* keybindings.removeKeybindingRule({
        key: "mod+r",
        command: "script.run-tests.run",
      });
      assert.deepEqual(yield* persisted, [
        futureCommand,
        badShortcut,
        { key: "mod+shift+r", command: "script.run-tests.run" },
      ]);
      assert.deepEqual(
        removed.issues.map((issue) => issue.kind === "keybindings.invalid-entry" && issue.index),
        [0, 1],
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );
});
