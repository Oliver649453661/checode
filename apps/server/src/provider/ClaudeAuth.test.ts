import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { type ProviderAuthState, ProviderInstanceId } from "@cheche/contracts";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { stageClaudeReauth } from "./Drivers/ClaudeReauth.ts";
import {
  claudeSignInUrl,
  claudeSignInUsesLoopbackCallback,
  extractClaudeSignInUrl,
  makeClaudeAuth,
} from "./ClaudeAuth.ts";

const testLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const owner = "session-1";
const PRINTED_URL = "https://claude.ai/oauth/authorize?abc123";
const OPENED_URL =
  "https://claude.com/cai/oauth/authorize?code=true&redirect_uri=http%3A%2F%2Flocalhost%3A40123%2Fcallback&state=s";

const fakeClaude = (
  dir: string,
  options: { readonly skipBrowser?: boolean; readonly printedLine?: string } = {},
) => `#!/bin/sh
dir='${dir}'
case "$1 $2" in
"auth login")
  echo "$3" > "$dir/method"
  echo $$ > "$dir/pid"
  echo "Opening browser to sign in…"
  ${options.skipBrowser ? ":" : `if [ -n "$BROWSER" ] && [ "$BROWSER" != true ]; then "$BROWSER" '${OPENED_URL}'; fi`}
  echo "If the browser didn't open, visit:"
  printf '%s\\n' '${options.printedLine ?? PRINTED_URL}'
  printf 'Paste code here if prompted > '
  if [ -e "$dir/callback" ]; then
    read -r done < "$dir/callback"
  else
    IFS= read -r code || { echo "Input ended before a code was pasted."; exit 1; }
    printf '%s' "$code" > "$dir/received"
    [ "$code" = good-code ] || exit 1
  fi
  touch "$dir/signed-in"
  echo "Login successful."
  ;;
"auth status")
  if [ -e "$dir/signed-in" ]; then echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit 0; fi
  echo '{"loggedIn":false,"authMethod":"none"}'; exit 1
  ;;
"auth logout") rm -f "$dir/signed-in" ;;
esac
`;

const makeHarness = Effect.fn("ClaudeAuth.test.makeHarness")(function* (
  options: {
    readonly statusSaysSignedOut?: boolean;
    readonly skipBrowser?: boolean;
    readonly printedLine?: string;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "che-claude-auth-" });
  const binaryPath = `${dir}/claude`;
  const script = fakeClaude(dir, options);
  yield* fs.writeFileString(
    binaryPath,
    options.statusSaysSignedOut ? script.replace('touch "$dir/signed-in"', ":") : script,
    { mode: 0o755 },
  );
  let changes = 0;
  const controller = yield* makeClaudeAuth({
    instanceId: ProviderInstanceId.make("claudeAgent"),
    credentialKey: `claude:home:${dir}`,
    binaryPath,
    environment: { PATH: "/usr/bin:/bin", HOME: dir },
    onChanged: Effect.sync(() => {
      changes++;
    }),
  }).pipe(Effect.provideService(HostProcess.HomeDirectory, dir));
  const waitFor = (predicate: (state: ProviderAuthState) => boolean) =>
    controller
      .subscribe(owner)
      .pipe(Stream.filter(predicate), Stream.runHead, Effect.map(Option.getOrThrow));
  return {
    fs,
    dir,
    controller,
    waiting: waitFor((state) => state.phase === "waiting"),
    finished: waitFor(
      (state) =>
        state.phase === "succeeded" || state.phase === "failed" || state.phase === "cancelled",
    ),
    changes: () => changes,
  };
});

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("Claude Code sign-in", () => {
  it.live("passes the pasted code to the CLI and checks auth status", () =>
    Effect.gen(function* () {
      const { fs, dir, controller, waiting, finished, changes } = yield* makeHarness();
      yield* controller.start(owner, Effect.void, "console", undefined, "client");
      const prompt = yield* waiting;
      assert.deepInclude(prompt.interaction, {
        type: "browser",
        url: PRINTED_URL,
        acceptsCallback: true,
      });
      yield* controller.complete(owner, { flowId: prompt.flowId!, callbackUrl: " good-code " });
      assert.strictEqual((yield* finished).phase, "succeeded");
      assert.strictEqual(yield* fs.readFileString(`${dir}/received`), "good-code");
      assert.strictEqual((yield* fs.readFileString(`${dir}/method`)).trim(), "--console");
      assert.strictEqual(changes(), 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live(
    "finishes through the localhost callback in server mode and falls back to ANSI-wrapped link",
    () =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const loopback = yield* makeHarness();
        yield* spawner.exitCode(ChildProcess.make("mkfifo", [`${loopback.dir}/callback`]));
        yield* loopback.controller.start(owner, Effect.void, undefined, undefined, "server");
        const prompt = yield* loopback.waiting;
        assert.deepInclude(prompt.interaction, { url: OPENED_URL, acceptsCallback: false });
        yield* loopback.fs.writeFileString(`${loopback.dir}/callback`, "done\n");
        assert.strictEqual((yield* loopback.finished).phase, "succeeded");

        const fallback = yield* makeHarness({
          skipBrowser: true,
          printedLine: `\u001b[36mVisit: ${PRINTED_URL}\u001b[0m`,
        });
        yield* fallback.controller.start(owner, Effect.void, undefined, undefined, "server");
        const ansiPrompt = yield* fallback.waiting;
        assert.deepInclude(ansiPrompt.interaction, { url: PRINTED_URL, acceptsCallback: true });
        yield* fallback.controller.complete(owner, {
          flowId: ansiPrompt.flowId!,
          callbackUrl: "good-code",
        });
        assert.strictEqual((yield* fallback.finished).phase, "succeeded");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("fails without echoing a rejected code or trusting exit 0 while signed out", () =>
    Effect.gen(function* () {
      const rejected = yield* makeHarness();
      yield* rejected.controller.start(owner, Effect.void, "claudeai", undefined, "client");
      const prompt = yield* rejected.waiting;
      const malformed = yield* Effect.flip(
        rejected.controller.complete(owner, {
          flowId: prompt.flowId!,
          callbackUrl: "secret code-123",
        }),
      );
      assert.notInclude(malformed.detail, "secret");
      yield* rejected.controller.complete(owner, {
        flowId: prompt.flowId!,
        callbackUrl: "secret-code-123",
      });
      const done = yield* rejected.finished;
      assert.strictEqual(done.phase, "failed");
      assert.notInclude(JSON.stringify(done), "secret-code-123");

      const unsigned = yield* makeHarness({ statusSaysSignedOut: true });
      yield* unsigned.controller.start(owner, Effect.void, "claudeai", undefined, "client");
      const p2 = yield* unsigned.waiting;
      yield* unsigned.controller.complete(owner, { flowId: p2.flowId!, callbackUrl: "good-code" });
      assert.strictEqual((yield* unsigned.finished).phase, "failed");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("cancel stops the CLI and logout runs the CLI's logout", () =>
    Effect.gen(function* () {
      const { fs, dir, controller, waiting, changes } = yield* makeHarness();
      yield* controller.start(owner, Effect.void, "claudeai", undefined, "client");
      const prompt = yield* waiting;
      const pid = Number((yield* fs.readFileString(`${dir}/pid`)).trim());
      assert.strictEqual((yield* controller.cancel(owner, prompt.flowId!)).phase, "cancelled");
      assert.throws(() => process.kill(pid, 0));
      assert.strictEqual(changes(), 1);

      yield* fs.writeFileString(`${dir}/signed-in`, "");
      yield* controller.logout(Effect.void);
      assert.isFalse(yield* fs.exists(`${dir}/signed-in`));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});

describe("Claude sign-in links", () => {
  it("accepts only Anthropic sign-in links and classifies loopback versus code callbacks", () => {
    assert.strictEqual(claudeSignInUrl(PRINTED_URL), PRINTED_URL);
    assert.strictEqual(
      extractClaudeSignInUrl(`\u001b[4mOpen (${PRINTED_URL}).\u001b[0m`),
      PRINTED_URL,
    );
    for (const url of [
      "http://claude.ai/oauth/authorize",
      "https://claude.ai.evil.test/oauth",
      "https://user:pass@claude.ai/oauth",
      "javascript:alert(1)",
    ]) {
      assert.isUndefined(claudeSignInUrl(url));
    }
    const withRedirect = (uri: string) =>
      `https://claude.ai/oauth/authorize?redirect_uri=${encodeURIComponent(uri)}`;
    assert.isTrue(claudeSignInUsesLoopbackCallback(OPENED_URL));
    assert.isTrue(claudeSignInUsesLoopbackCallback(withRedirect("http://127.0.0.1:54321/cb")));
    assert.isTrue(claudeSignInUsesLoopbackCallback(withRedirect("http://[::1]:54321/cb")));
    for (const uri of [
      "https://console.anthropic.com/oauth/code/callback",
      "https://localhost:40123/callback",
      "http://localhost:0/callback",
      "http://localhost.evil.test:40123/callback",
    ]) {
      assert.isFalse(claudeSignInUsesLoopbackCallback(withRedirect(uri)));
    }
  });
});

const fileLoginCli = `
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
const dir = process.env.CLAUDE_CONFIG_DIR;
const state = path.join(dir, ".claude.json");
const credentials = path.join(dir, ".credentials.json");
if (process.argv[3] === "status") {
  const account = JSON.parse(fs.readFileSync(state, "utf8")).oauthAccount;
  console.log(JSON.stringify({ loggedIn: true, email: account.emailAddress }));
} else if (process.argv[3] === "logout") {
  if (!fs.existsSync(path.join(dir, ".che-claude-reauth.json.selection-lock"))) process.exit(1);
  fs.rmSync(credentials);
  fs.writeFileSync(state, "{}");
} else {
  if (!fs.existsSync(path.join(dir, "settings.json")) || fs.existsSync(credentials)) process.exit(1);
  console.log("Visit: \\x1b[36m${PRINTED_URL}\\x1b[0m");
  for await (const line of createInterface({ input: process.stdin })) {
    const email = line === "wrong" ? "other@example.test" : "saved@example.test";
    fs.writeFileSync(state, JSON.stringify({ oauthAccount: { emailAddress: email, accountUuid: "saved", organizationUuid: "org", displayName: "new" } }));
    fs.writeFileSync(credentials, JSON.stringify({ claudeAiOauth: { accessToken: "fresh-value" } }));
    process.exit(0);
  }
}
`;

it.live.each([
  "success",
  "wrong",
  "cancel",
  "changed",
  "rollback",
  "refreshed",
  "logout",
  "mismatched-folder",
] as const)("keeps an existing file login isolated until verified (%s)", (mode) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-claude-test-" });
    const directory = path.join(root, "saved");
    const win = yield* HostProcess.isWindows;
    const node = yield* HostProcess.ExecutablePath;
    const script = path.join(root, "cli.mjs");
    const binaryPath = path.join(root, win ? "claude.cmd" : "claude");
    yield* fs.makeDirectory(directory);
    yield* fs.writeFileString(script, fileLoginCli);
    yield* fs.writeFileString(
      binaryPath,
      win
        ? `@echo off\r\n"${node}" "${script}" %*\r\n`
        : `#!/bin/sh\nexec "${node}" "${script}" "$@"\n`,
      { mode: 0o755 },
    );
    const statePath = path.join(directory, ".claude.json");
    const credentialsPath = path.join(directory, ".credentials.json");
    const account = {
      emailAddress: "Saved@example.test",
      accountUuid: "saved",
      organizationUuid: "org",
    };
    const saved = { oauthAccount: account, projects: { untouched: true } };
    const old = { claudeAiOauth: { accessToken: "previous-value" }, mcpOAuth: { retained: true } };
    const external = { ...old, claudeAiOauth: { accessToken: "external-value" } };
    yield* fs.writeFileString(path.join(directory, "settings.json"), "{}");
    yield* fs.writeFileString(statePath, JSON.stringify(saved));
    yield* fs.writeFileString(credentialsPath, JSON.stringify(old));
    let changes = 0;
    let tokenWrites = 0;
    let cleared = false;
    const controller = yield* makeClaudeAuth({
      instanceId: ProviderInstanceId.make("claude-work"),
      credentialKey: `claude:home:${directory}`,
      binaryPath,
      environment: {
        ...(yield* HostProcess.Environment),
        CLAUDE_CONFIG_DIR: directory,
        CLAUDE_SECURESTORAGE_CONFIG_DIR: undefined,
        HOME: root,
      },
      savedAccount: {
        directory,
        email: Effect.succeed(
          mode === "mismatched-folder" ? "other@example.test" : "Saved@example.test",
        ),
        clear: Effect.sync(() => {
          cleared = true;
        }),
      },
      onChanged: Effect.sync(() => {
        changes++;
      }),
    }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, root),
      Effect.provideService(HostProcess.Platform, win ? "win32" : "linux"),
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        rename: (from, to) => {
          if (to === credentialsPath) tokenWrites++;
          if (mode === "success" && to === credentialsPath) {
            return fs
              .rename(from, to)
              .pipe(
                Effect.andThen(
                  fs.writeFileString(
                    statePath,
                    JSON.stringify({ ...saved, lastProject: "recent" }),
                  ),
                ),
              );
          }
          if ((mode === "rollback" || mode === "refreshed") && to === statePath) {
            const refresh =
              mode === "refreshed"
                ? fs.writeFileString(credentialsPath, JSON.stringify(external))
                : Effect.void;
            return refresh.pipe(
              Effect.andThen(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "rename",
                }),
              ),
            );
          }
          return fs.rename(from, to);
        },
      }),
    );

    if (mode === "logout") {
      const staged = (yield* stageClaudeReauth({
        instanceId: ProviderInstanceId.make("claude-other"),
        directory,
      }))!;
      yield* fs.writeFileString(path.join(staged.directory, ".claude.json"), JSON.stringify(saved));
      yield* fs.writeFileString(
        path.join(staged.directory, ".credentials.json"),
        JSON.stringify(external),
      );
      const journal = path.join(directory, ".che-claude-reauth.json");
      yield* fs.writeFileString(journal, "{}");
      yield* controller.logout(Effect.void);
      assert.isTrue(cleared);
      assert.strictEqual(changes, 1);
      assert.isFalse(yield* fs.exists(journal));
      yield* Effect.flip(staged.commit("saved@example.test"));
      assert.isFalse(yield* fs.exists(credentialsPath));
      return;
    }

    const wait = (phases: ReadonlyArray<string>) =>
      controller.subscribe(owner).pipe(
        Stream.filter((s) => phases.includes(s.phase)),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
    yield* controller.start(owner, Effect.void, undefined, undefined, "server");
    const prompt = yield* wait(["waiting", "failed"]);
    if (mode === "mismatched-folder") {
      assert.strictEqual(prompt.phase, "failed");
      assert.strictEqual(yield* fs.readFileString(credentialsPath), JSON.stringify(old));
      assert.strictEqual(tokenWrites, 0);
      return;
    }
    if (mode === "changed") yield* fs.writeFileString(credentialsPath, JSON.stringify(external));
    if (mode === "success") {
      yield* fs.writeFileString(
        credentialsPath,
        JSON.stringify({ ...old, mcpOAuth: { retained: true, recent: true } }),
      );
    }
    if (mode === "cancel") {
      yield* controller.cancel(owner, prompt.flowId!);
    } else {
      yield* controller.complete(owner, { flowId: prompt.flowId!, callbackUrl: mode });
    }
    const result = yield* wait(["succeeded", "cancelled", "failed"]);
    assert.strictEqual(
      result.phase,
      mode === "success" ? "succeeded" : mode === "cancel" ? "cancelled" : "failed",
    );
    assert.notMatch(JSON.stringify(result), /previous-value|fresh-value|external-value/);
    assert.strictEqual(changes, mode === "success" ? 1 : 0);
    assert.strictEqual(
      tokenWrites,
      mode === "success" || mode === "refreshed" ? 1 : mode === "rollback" ? 2 : 0,
    );
    assert.deepStrictEqual(
      JSON.parse(yield* fs.readFileString(credentialsPath)),
      mode === "success"
        ? {
            mcpOAuth: { retained: true, recent: true },
            claudeAiOauth: { accessToken: "fresh-value" },
          }
        : mode === "changed" || mode === "refreshed"
          ? external
          : old,
    );
    const state = JSON.parse(yield* fs.readFileString(statePath));
    if (mode === "success") {
      assert.deepStrictEqual(state.projects, saved.projects);
      assert.strictEqual(state.lastProject, "recent");
      assert.strictEqual(state.oauthAccount.displayName, "new");
    } else {
      assert.deepStrictEqual(state, saved);
    }
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("allows direct file sign-in only before a Claude identity is bound", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped();
    const input = { instanceId: ProviderInstanceId.make("claude-work"), directory };
    assert.isUndefined(yield* stageClaudeReauth(input));
    const bound = { ...input, expectedEmail: "saved@example.test" };
    assert.isTrue((yield* stageClaudeReauth(bound).pipe(Effect.exit))._tag === "Failure");
    yield* fs.writeFileString(
      path.join(directory, ".claude.json"),
      '{"oauthAccount":{"accountUuid":"saved"}}',
    );
    assert.isTrue((yield* stageClaudeReauth(input).pipe(Effect.exit))._tag === "Failure");
    assert.isTrue(
      (yield* stageClaudeReauth({ ...bound, fileBacked: false }).pipe(Effect.exit))._tag ===
        "Failure",
    );
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "serializes competing commits and recovers a Claude login interrupted between renames",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const input = {
        instanceId: ProviderInstanceId.make("claude-work"),
        directory: path.join(root, "account"),
      };
      const credentials = (dir: string) => path.join(dir, ".credentials.json");
      const state = (dir: string) => path.join(dir, ".claude.json");
      const prepare = Effect.fnUntraced(function* (dir: string, name: string) {
        yield* fs.writeFileString(
          credentials(dir),
          JSON.stringify({ claudeAiOauth: { accessToken: "secret-" + name } }),
        );
        yield* fs.writeFileString(
          state(dir),
          JSON.stringify({ oauthAccount: { accountUuid: "saved", displayName: name } }),
        );
      });
      yield* fs.makeDirectory(input.directory);
      yield* prepare(input.directory, "original");
      const stage = Effect.fnUntraced(function* (name: string) {
        const login = (yield* stageClaudeReauth(input))!;
        yield* prepare(login.directory, name);
        return login.commit(undefined);
      });
      const commits = yield* Effect.all(
        [Effect.result(yield* stage("left")), Effect.result(yield* stage("right"))],
        { concurrency: 2 },
      );
      assert.strictEqual(commits.filter((r) => r._tag === "Success").length, 1);
      const winner = commits[0]._tag === "Success" ? "left" : "right";

      const interrupted = yield* stage("replacement-token");
      let wroteToken = false;
      const result = yield* interrupted.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          rename(from, to) {
            if (
              to === state(input.directory) ||
              (wroteToken && to === credentials(input.directory))
            ) {
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "rename",
                }),
              );
            }
            if (to === credentials(input.directory)) wroteToken = true;
            return fs.rename(from, to);
          },
        }),
        Effect.result,
      );
      assert.strictEqual(result._tag, "Failure");
      assert.notInclude(
        yield* fs.readFileString(path.join(input.directory, ".che-claude-reauth.json")),
        "secret-",
      );
      const previous = yield* fs.readFileString(state(input.directory));
      const switched = JSON.stringify({ oauthAccount: { accountUuid: "different" } });
      yield* fs.writeFileString(state(input.directory), switched);
      assert.strictEqual((yield* stageClaudeReauth(input).pipe(Effect.result))._tag, "Failure");
      assert.strictEqual(yield* fs.readFileString(state(input.directory)), switched);
      yield* fs.writeFileString(state(input.directory), previous);
      yield* stageClaudeReauth(input);
      assert.include(yield* fs.readFileString(state(input.directory)), "replacement-token");
      assert.notInclude(yield* fs.readFileString(credentials(input.directory)), winner);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect.each(["logout", "switch", "rollback-logout"] as const)(
  "aborts reauth before rename when an external CLI triggers %s",
  (scenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-claude-ext-race-" });
      const directory = path.join(root, "account");
      const credentialsPath = path.join(directory, ".credentials.json");
      const statePath = path.join(directory, ".claude.json");
      const journalPath = path.join(directory, ".che-claude-reauth.json");
      const input = { instanceId: ProviderInstanceId.make("claude-ext-race"), directory };
      const writeAccount = Effect.fnUntraced(function* (dir: string, uuid: string, token: string) {
        yield* fs.writeFileString(
          path.join(dir, ".credentials.json"),
          JSON.stringify({ claudeAiOauth: { accessToken: token } }),
        );
        yield* fs.writeFileString(
          path.join(dir, ".claude.json"),
          JSON.stringify({ oauthAccount: { accountUuid: uuid, displayName: token } }),
        );
      });
      yield* fs.makeDirectory(directory);
      yield* writeAccount(directory, "saved", "original-token");

      let injected = false;
      let credentialsCommitted = false;
      const racingFs: FileSystem.FileSystem = {
        ...fs,
        rename(from, to) {
          return Effect.gen(function* () {
            if (to === journalPath) {
              yield* fs.rename(from, to);
              if (scenario !== "rollback-logout" && !injected) {
                injected = true;
                if (scenario === "logout") {
                  yield* fs.remove(credentialsPath);
                  yield* fs.writeFileString(statePath, JSON.stringify({}));
                } else {
                  yield* writeAccount(directory, "other-user", "other-token");
                }
              }
              return;
            }
            if (to === credentialsPath && !credentialsCommitted) {
              credentialsCommitted = true;
              return yield* fs.rename(from, to);
            }
            if (scenario === "rollback-logout" && to === statePath) {
              return yield* PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "rename",
              });
            }
            return yield* fs.rename(from, to);
          });
        },
        open(filePath, options) {
          return Effect.gen(function* () {
            if (
              scenario === "rollback-logout" &&
              credentialsCommitted &&
              !injected &&
              filePath.endsWith("contents.tmp")
            ) {
              injected = true;
              yield* fs.remove(credentialsPath);
              yield* fs.writeFileString(statePath, JSON.stringify({}));
            }
            return yield* fs.open(filePath, options);
          });
        },
      };

      const staged = (yield* stageClaudeReauth(input).pipe(
        Effect.provideService(FileSystem.FileSystem, racingFs),
      ))!;
      yield* writeAccount(staged.directory, "saved", "refreshed-token");

      assert.strictEqual(
        (yield* staged
          .commit(undefined)
          .pipe(Effect.provideService(FileSystem.FileSystem, racingFs), Effect.result))._tag,
        "Failure",
      );
      assert.isTrue(injected);
      assert.isFalse(yield* fs.exists(journalPath));
      if (scenario === "switch") {
        assert.include(yield* fs.readFileString(credentialsPath), "other-token");
        assert.include(yield* fs.readFileString(statePath), "other-user");
      } else {
        assert.isFalse(yield* fs.exists(credentialsPath));
        assert.strictEqual(yield* fs.readFileString(statePath), "{}");
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);
