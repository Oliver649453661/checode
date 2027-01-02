// @effect-diagnostics nodeBuiltinImport:off -- the fake CLI and its leftover child are real processes.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { ProviderSessionId, ThreadId } from "@cheche/contracts";
import { ProviderEventLoggers } from "@cheche/provider-core/server/ProviderEventLoggers";
import { makeProviderFailure } from "@cheche/provider-core/server/failure";
import { signalProcessGroup } from "@cheche/provider-core/server/processGroup";
import { AgentScope } from "@cheche/shared/AgentScope";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { FetchHttpClient } from "effect/http";
import * as TestClock from "effect/testing/TestClock";

import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../../background/HostPowerMonitor.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as ServerSettings from "../../serverSettings.ts";
import {
  ClaudeAgentSdkQueryRunner,
  type ClaudeAgentSdkQueryOpenInput,
  layerQueryRunner,
  makeClaudeDescendantPoll,
  spawnClaudeProcessGroup,
} from "./ClaudeAdapterV2.ts";

const FORK_SESSION_ID = "11111111-1111-4111-8111-111111111111";

type FakeProtocolCliEvent =
  | {
      readonly type: "started";
      readonly attempt: number;
      readonly argv: ReadonlyArray<string>;
    }
  | {
      readonly type: "control";
      readonly attempt: number;
      readonly subtype: string;
      readonly request: Record<string, unknown>;
    }
  | {
      readonly type: "user";
      readonly attempt: number;
      readonly message: unknown;
    }
  | {
      readonly type: "exit";
      readonly attempt: number;
    };

const FAKE_PROTOCOL_CLI_SOURCE = [
  'import * as fs from "node:fs";',
  'import * as net from "node:net";',
  'import * as os from "node:os";',
  'import * as path from "node:path";',
  'import * as readline from "node:readline";',
  'import { fileURLToPath } from "node:url";',
  "const dir = path.dirname(fileURLToPath(import.meta.url));",
  "let attempt = 1;",
  "while (true) {",
  "  try {",
  '    fs.closeSync(fs.openSync(path.join(dir, `attempt-${attempt}`), "wx"));',
  "    break;",
  "  } catch {",
  "    attempt += 1;",
  "  }",
  "}",
  'const mode = process.env.CHE_TEST_CLI_MODE ?? "normal";',
  "const rulesJson = process.env.CHE_TEST_RULES_JSON;",
  "const pending = [];",
  "let connected = false;",
  'const socket = net.connect(Number(process.env.CHE_TEST_EVENT_PORT), "127.0.0.1");',
  'socket.on("error", () => {});',
  "const emit = (event) => {",
  "  const line = `${JSON.stringify({ ...event, attempt })}\\n`;",
  "  if (connected) socket.write(line); else pending.push(line);",
  "};",
  'socket.on("connect", () => {',
  "  connected = true;",
  "  for (const line of pending.splice(0)) socket.write(line);",
  "});",
  'emit({ type: "started", argv: process.argv.slice(2) });',
  "const reply = (requestId, response) => {",
  '  process.stdout.write(`${JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: requestId, response } })}\\n`);',
  "};",
  "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
  'rl.on("line", (line) => {',
  "  const trimmed = line.trim();",
  "  if (!trimmed) return;",
  "  let msg;",
  "  try { msg = JSON.parse(trimmed); } catch { return; }",
  '  if (msg.type === "control_request") {',
  "    const request = msg.request ?? {};",
  '    const subtype = String(request.subtype ?? "");',
  '    emit({ type: "control", subtype, request });',
  '    if (mode === "hang-init" && subtype === "initialize") return;',
  '    if (mode === "stall-first-mcp" && attempt === 1 && subtype === "mcp_set_servers") return;',
  '    if (subtype === "initialize") reply(msg.request_id, {});',
  '    else if (subtype === "mcp_set_servers") {',
  "      reply(msg.request_id, { added: Object.keys(request.servers ?? {}), removed: [], errors: {} });",
  '    } else if (subtype === "list_permission_rules") {',
  "      reply(msg.request_id, rulesJson ? JSON.parse(rulesJson) : { state: { rules: [] } });",
  "    } else {",
  "      reply(msg.request_id, {});",
  "    }",
  '  } else if (msg.type === "user") {',
  '    emit({ type: "user", message: msg });',
  "  }",
  "});",
  'rl.on("close", () => {',
  "  try { process.chdir(os.tmpdir()); } catch {}",
  "  socket.destroy();",
  "  process.exit(0);",
  "});",
].join("\n");

const resumeArgValue = (argv: ReadonlyArray<string>) => {
  const inline = argv.find((arg) => arg.startsWith("--resume="));
  if (inline !== undefined) return inline.slice("--resume=".length);
  const index = argv.indexOf("--resume");
  return index >= 0 ? argv[index + 1] : undefined;
};

const makeFakeProtocolCli = Effect.fnUntraced(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "che-claude-protocol-cli-" });
  const cli = path.join(dir, "claude.mjs");
  yield* fileSystem.writeFileString(cli, FAKE_PROTOCOL_CLI_SOURCE);
  const events = yield* Queue.unbounded<FakeProtocolCliEvent>();
  const sockets = new Set<NodeNet.Socket>();
  const closeResolvers = new Map<number, PromiseWithResolvers<void>>();
  const ensureCloseResolver = (attempt: number) => {
    let resolver = closeResolvers.get(attempt);
    if (resolver === undefined) {
      resolver = Promise.withResolvers<void>();
      closeResolvers.set(attempt, resolver);
    }
    return resolver;
  };
  const server = NodeNet.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    let buffer = "";
    let attempt: number | undefined;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex >= 0) {
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        if (line.length > 0) {
          const event = JSON.parse(line) as FakeProtocolCliEvent;
          attempt = event.attempt;
          ensureCloseResolver(attempt);
          Queue.offerUnsafe(events, event);
        }
        newlineIndex = buffer.indexOf("\n");
      }
    });
    socket.once("close", () => {
      sockets.delete(socket);
      if (attempt !== undefined) {
        Queue.offerUnsafe(events, { type: "exit", attempt });
        ensureCloseResolver(attempt).resolve();
      }
    });
  });
  const port = yield* Effect.promise(
    () =>
      new Promise<number>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          const address = server.address();
          if (address && typeof address === "object") resolve(address.port);
          else reject(new Error("Expected TCP address"));
        });
      }),
  );
  yield* Effect.addFinalizer(() =>
    Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          for (const socket of sockets) socket.destroy();
          server.close(() => resolve());
        }),
    ),
  );
  const awaitExit = (attempt: number) => Effect.promise(() => ensureCloseResolver(attempt).promise);
  const nextMatching = <T extends FakeProtocolCliEvent>(
    predicate: (event: FakeProtocolCliEvent) => event is T,
  ) =>
    Effect.gen(function* () {
      while (true) {
        const event = yield* Queue.take(events);
        if (predicate(event)) return event;
      }
    });
  return {
    cli,
    port,
    events,
    awaitExit,
    nextMatching,
  };
});

const sessionEntry = (uuid: string, parentUuid: string | null, message: unknown) => ({
  type: parentUuid === null ? "user" : "assistant",
  uuid,
  parentUuid,
  sessionId: FORK_SESSION_ID,
  cwd: "/repo",
  isSidechain: false,
  timestamp: "2026-10-01T00:00:00.000Z",
  message,
});

const writeClaudeSession = Effect.fnUntraced(function* (
  configDir: string,
  entries: ReadonlyArray<unknown> = [
    sessionEntry("aaaaaaaa-0000-4000-8000-000000000001", null, { role: "user", content: "hello" }),
    sessionEntry("aaaaaaaa-0000-4000-8000-000000000002", "aaaaaaaa-0000-4000-8000-000000000001", {
      role: "assistant",
      content: [{ type: "text", text: "hi" }],
    }),
  ],
  cwd = "/repo",
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projectDir = path.join(configDir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  yield* fileSystem.makeDirectory(projectDir, { recursive: true });
  yield* fileSystem.writeFileString(
    path.join(projectDir, `${FORK_SESSION_ID}.jsonl`),
    entries.map((line) => JSON.stringify(line)).join("\n"),
  );
  return projectDir;
});

const baseDeps = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  Layer.succeed(ProviderEventLoggers, { native: undefined, canonical: undefined }),
);
const realPortDiscovery = PortScanner.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      ProcessRunner.layer,
      FetchHttpClient.layer,
      BackgroundPolicy.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest(),
            Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make()),
          ),
        ),
      ),
    ),
  ),
  Layer.provide(baseDeps),
);
const realQueryRunner = layerQueryRunner.pipe(
  Layer.provide(realPortDiscovery),
  Layer.provideMerge(baseDeps),
);

const resumedMcpQueryInput = {
  threadId: ThreadId.make("thread-restart-registration"),
  providerSessionId: ProviderSessionId.make("session-restart-registration"),
  options: {
    resume: FORK_SESSION_ID,
    model: "claude-sonnet-4-6",
    tools: [],
    permissionMode: "default",
    mcpServers: {
      "che-code": {
        type: "http",
        url: "http://localhost:3773/mcp",
        headers: { Authorization: "Bearer test-mcp-credential" },
      },
    },
  },
} satisfies ClaudeAgentSdkQueryOpenInput;

it.effect("forks a session stored under the instance's own CLAUDE_CONFIG_DIR", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "che-claude-fork-config-",
      });
      const projectDir = yield* writeClaudeSession(configDir);
      const hostConfigDir = (yield* HostProcess.Environment).CLAUDE_CONFIG_DIR;

      const runner = yield* ClaudeAgentSdkQueryRunner;
      const forked = yield* runner.forkSession({
        sessionId: FORK_SESSION_ID,
        options: { dir: "/repo" },
        environment: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
        threadId: ThreadId.make("thread-fork-config-dir"),
        providerSessionId: ProviderSessionId.make("session-fork-config-dir"),
      });

      assert.notEqual(forked.sessionId, FORK_SESSION_ID);
      const transcript = yield* fileSystem.readFileString(
        path.join(projectDir, `${forked.sessionId}.jsonl`),
      );
      assert.include(transcript, '"content":"hello"');
      assert.include(transcript, '"text":"hi"');
      const inheritedHead = transcript
        .trim()
        .split("\n")
        .findLast((line) => line.includes('"type":"assistant"'))
        ?.match(/"uuid"\s*:\s*"([^"]+)"/)?.[1];
      assert.isString(inheritedHead);
      assert.equal(forked.headMessageId, inheritedHead);
      assert.equal((yield* HostProcess.Environment).CLAUDE_CONFIG_DIR, hostConfigDir);
    }),
  ).pipe(Effect.provide(realQueryRunner)),
);

it.effect("resumes a session whose history exceeds the status-probe output limit", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const configDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "che-claude-large-history-",
    });
    const cwd = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "che-claude-large-cwd-",
    });
    yield* writeClaudeSession(
      configDir,
      [
        {
          ...sessionEntry("aaaaaaaa-0000-4000-8000-000000000001", null, {
            role: "user",
            content: "x".repeat(9 * 1024 * 1024),
          }),
          cwd,
        },
      ],
      cwd,
    );
    const fixture = yield* makeFakeProtocolCli();
    const runner = yield* ClaudeAgentSdkQueryRunner;
    const { mcpServers: _mcpServers, ...options } = resumedMcpQueryInput.options;
    const session = yield* runner.open({
      ...resumedMcpQueryInput,
      resume: true,
      options: {
        ...options,
        cwd,
        executable: "node",
        pathToClaudeCodeExecutable: fixture.cli,
        env: {
          ...process.env,
          CLAUDE_CONFIG_DIR: configDir,
          CHE_TEST_EVENT_PORT: String(fixture.port),
          CHE_TEST_CLI_MODE: "resume-only",
        },
      },
    });
    yield* Effect.addFinalizer(() =>
      session.close.pipe(Effect.orDie, Effect.andThen(fixture.awaitExit(1))),
    );
    const started = yield* fixture.nextMatching(
      (event): event is Extract<FakeProtocolCliEvent, { type: "started" }> =>
        event.type === "started",
    );
    assert.equal(resumeArgValue(started.argv), FORK_SESSION_ID);
  }).pipe(Effect.provide(realQueryRunner)),
);

it.effect("reopens a stalled MCP registration before delivering the resumed prompt", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFakeProtocolCli();
    const runner = yield* ClaudeAgentSdkQueryRunner;
    const opening = yield* runner
      .open({
        ...resumedMcpQueryInput,
        options: {
          ...resumedMcpQueryInput.options,
          executable: "node",
          pathToClaudeCodeExecutable: fixture.cli,
          env: {
            ...process.env,
            CHE_TEST_EVENT_PORT: String(fixture.port),
            CHE_TEST_CLI_MODE: "stall-first-mcp",
          },
        },
      })
      .pipe(Effect.forkChild);
    const firstStart = yield* fixture.nextMatching(
      (event): event is Extract<FakeProtocolCliEvent, { type: "started" }> =>
        event.type === "started" && event.attempt === 1,
    );
    yield* fixture.nextMatching(
      (event): event is Extract<FakeProtocolCliEvent, { type: "control" }> =>
        event.type === "control" && event.attempt === 1 && event.subtype === "mcp_set_servers",
    );
    yield* TestClock.adjust("90 seconds");
    yield* fixture.nextMatching(
      (event): event is Extract<FakeProtocolCliEvent, { type: "exit" }> =>
        event.type === "exit" && event.attempt === 1,
    );
    const secondStart = yield* fixture.nextMatching(
      (event): event is Extract<FakeProtocolCliEvent, { type: "started" }> =>
        event.type === "started" && event.attempt === 2,
    );
    const secondMcp = yield* fixture.nextMatching(
      (event): event is Extract<FakeProtocolCliEvent, { type: "control" }> =>
        event.type === "control" && event.attempt === 2 && event.subtype === "mcp_set_servers",
    );
    const session = yield* Fiber.join(opening);
    yield* Effect.addFinalizer(() => session.close.pipe(Effect.orDie));

    for (const started of [firstStart, secondStart]) {
      assert.equal(resumeArgValue(started.argv), FORK_SESSION_ID);
      assert.isFalse(
        started.argv.some((arg) => arg === "--mcp-config" || arg.startsWith("--mcp-config=")),
      );
    }
    assert.deepEqual(secondMcp.request.servers, resumedMcpQueryInput.options.mcpServers);
    const message = {
      type: "user",
      message: { role: "user", content: "Continue where you left off." },
      parent_tool_use_id: null,
      session_id: FORK_SESSION_ID,
    } satisfies SDKUserMessage;
    yield* session.offer(message);
    const delivered = yield* fixture.nextMatching(
      (event): event is Extract<FakeProtocolCliEvent, { type: "user" }> => event.type === "user",
    );
    assert.equal(delivered.attempt, 2);
    assert.deepEqual(delivered.message, message);
  }).pipe(Effect.provide(realQueryRunner)),
);

it.effect.each([
  { case: "a readable rule list", errors: undefined, readable: true },
  { case: "a settings file Claude skipped", errors: [{ file: "settings.json" }], readable: false },
])("reads Claude's permission rules only when no settings file was skipped: $case", (testCase) =>
  Effect.gen(function* () {
    const rules = [{ behavior: "deny" as const, rule: "mcp__probe__redeploy" }];
    const fixture = yield* makeFakeProtocolCli();
    const runner = yield* ClaudeAgentSdkQueryRunner;
    const { mcpServers: _mcpServers, ...options } = resumedMcpQueryInput.options;
    const session = yield* runner.open({
      ...resumedMcpQueryInput,
      options: {
        ...options,
        executable: "node",
        pathToClaudeCodeExecutable: fixture.cli,
        env: {
          ...process.env,
          CHE_TEST_EVENT_PORT: String(fixture.port),
          CHE_TEST_CLI_MODE: "permission-rules",
          CHE_TEST_RULES_JSON: JSON.stringify({ state: { rules, errors: testCase.errors } }),
        },
      },
    });
    yield* Effect.addFinalizer(() => session.close.pipe(Effect.orDie));
    const exit = yield* Effect.exit(session.listPermissionRules);
    if (testCase.readable) assert.deepEqual(exit, Exit.succeed(rules));
    else assert.isTrue(Exit.isFailure(exit));
  }).pipe(Effect.provide(realQueryRunner)),
);

it.effect("times out a CLI that never boots", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFakeProtocolCli();
    const runner = yield* ClaudeAgentSdkQueryRunner;
    const { resume, ...options } = resumedMcpQueryInput.options;
    const opening = yield* runner
      .open({
        ...resumedMcpQueryInput,
        options: {
          ...options,
          sessionId: resume,
          executable: "node",
          pathToClaudeCodeExecutable: fixture.cli,
          env: {
            ...process.env,
            CHE_TEST_EVENT_PORT: String(fixture.port),
            CHE_TEST_CLI_MODE: "hang-init",
          },
        },
      })
      .pipe(Effect.result, Effect.forkChild);
    yield* fixture.nextMatching(
      (event): event is Extract<FakeProtocolCliEvent, { type: "control" }> =>
        event.type === "control" && event.attempt === 1 && event.subtype === "initialize",
    );
    yield* TestClock.adjust("5 minutes");
    yield* fixture.nextMatching(
      (event): event is Extract<FakeProtocolCliEvent, { type: "control" }> =>
        event.type === "control" && event.attempt === 2 && event.subtype === "initialize",
    );
    yield* TestClock.adjust("5 minutes");
    const result = yield* Fiber.join(opening);

    assert.equal(result._tag, "Failure");
    if (result._tag === "Failure") {
      assert.equal(
        makeProviderFailure({
          cause: { _tag: "ProviderAdapterTurnStartError", cause: result.failure },
        }).message,
        "Claude timed out while starting up. Retry the turn; if it keeps failing, check Claude and the server logs.",
      );
    }
  }).pipe(Effect.provide(realQueryRunner)),
);

function fakeClaudeCli(script: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "che-claude-cli-"));
  const cli = NodePath.join(dir, "claude");
  NodeFS.writeFileSync(cli, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return cli;
}

const openFakeCli = (cli: string) =>
  Effect.gen(function* () {
    const runner = yield* ClaudeAgentSdkQueryRunner;
    return yield* runner.open({
      threadId: ThreadId.make("thread-fake-cli"),
      providerSessionId: ProviderSessionId.make("session-fake-cli"),
      options: {
        sessionId: "native-session-fake-cli",
        model: "claude-sonnet-4-6",
        tools: [],
        permissionMode: "default",
        pathToClaudeCodeExecutable: cli,
      },
    });
  });

// The leftover child holds a FIFO open; its death produces EOF without polling.
const makeFakeCliWithLeftover = (spawnLine: string) =>
  Effect.gen(function* () {
    const cli = fakeClaudeCli(['dir=$(dirname "$0")', spawnLine, "cat > /dev/null"].join("\n"));
    const dir = NodePath.dirname(cli);
    NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "alive")]);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        try {
          process.kill(Number(NodeFS.readFileSync(NodePath.join(dir, "leftover.pid"), "utf8")));
        } catch {}
        NodeFS.rmSync(dir, { recursive: true, force: true });
      }),
    );
    const alive = NodeFS.createReadStream(NodePath.join(dir, "alive"));
    const started = new Promise<void>((resolve) => alive.once("open", () => resolve()));
    const stopped = new Promise<void>((resolve) => alive.once("close", () => resolve()));
    alive.resume();
    return { cli, started, stopped };
  });

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("Claude CLI process", () => {
  it.effect("stops what the CLI left running via AgentScope when the session closes", () =>
    Effect.gen(function* () {
      const { cli, started, stopped } = yield* makeFakeCliWithLeftover(
        'sleep 600 > "$dir/alive" &\necho $! > "$dir/leftover.pid"',
      );
      const stoppedUnit = yield* Deferred.make<string>();
      const session = yield* openFakeCli(cli).pipe(
        Effect.provide(
          realQueryRunner.pipe(
            Layer.provide(
              Layer.succeed(AgentScope, {
                ...AgentScope.defaultValue(),
                wrap: ({ command, args }) =>
                  Effect.succeed({ command, args, unit: "checode-claude-test.scope" }),
                stop: (unit) => Deferred.succeed(stoppedUnit, unit).pipe(Effect.asVoid),
              }),
            ),
          ),
        ),
      );
      yield* Effect.promise(() => started);
      yield* session.close;
      yield* Effect.promise(() => stopped);
      assert.strictEqual(yield* Deferred.await(stoppedUnit), "checode-claude-test.scope");
    }),
  );

  it.effect.each([
    [
      "a job in its own process group",
      `perl -e 'setpgrp(0, 0); exec @ARGV' sleep 600 > "$dir/alive" &\necho $! > "$dir/leftover.pid"`,
    ],
    [
      "a job detached before a poll saw it",
      `perl -e 'setpgrp(0, 0); exec @ARGV' sh -c 'sleep 600 > "$1/alive" & echo $! > "$1/leftover.pid"' sh "$dir"`,
    ],
  ] as const)("stops %s when the session closes", ([, spawnLine]) =>
    Effect.gen(function* () {
      const { cli, started, stopped } = yield* makeFakeCliWithLeftover(spawnLine);
      const session = yield* openFakeCli(cli).pipe(Effect.provide(realQueryRunner));
      yield* Effect.promise(() => started);
      yield* session.close;
      yield* Effect.promise(() => stopped);
    }),
  );

  const processRow = (pid: number, ppid: number, startedSecond: number) => ({
    pid,
    ppid,
    pgid: pid,
    startTimeSeconds: startedSecond,
  });

  it.effect(
    "stops at exit only what the CLI left running, never a process that took a job's pid",
    () => {
      const orphan = processRow(1300, 1, 1);
      const unrelated = [processRow(1100, 1, 2), processRow(1200, 1, 1)];
      const tables = [
        [
          processRow(1000, 10, 0),
          processRow(1001, 1000, 0),
          processRow(1100, 1001, 1),
          processRow(1200, 1001, 1),
          processRow(1300, 1001, 1),
        ],
        [processRow(1000, 10, 0), orphan],
        [processRow(1000, 10, 0), ...unrelated, orphan],
        [...unrelated, orphan],
      ];
      const tracker = makeClaudeDescendantPoll(Effect.sync(() => tables.shift() ?? [])).track(1000);
      return Effect.gen(function* () {
        yield* tracker.refresh;
        yield* tracker.refresh;
        yield* tracker.refresh;
        assert.deepStrictEqual(
          (yield* tracker.leftovers).tracked.map((row) => row.pid),
          [1300],
        );
      });
    },
  );

  it.effect("reads the process table once per poll for every working CLI", () => {
    let reads = 0;
    const descendantPoll = makeClaudeDescendantPoll(
      Effect.sync(() => {
        reads++;
        return [
          processRow(1000, 10, 0),
          processRow(1100, 1000, 1),
          processRow(2000, 10, 0),
          processRow(2100, 2000, 1),
        ];
      }),
    );
    const first = descendantPoll.track(1000);
    const second = descendantPoll.track(2000);
    return Effect.gen(function* () {
      first.work();
      second.work();
      yield* descendantPoll.poll;
      assert.strictEqual(reads, 1);
      assert.deepStrictEqual(
        [...first.tracked.values()].map((row) => row.pid),
        [1100],
      );
      assert.deepStrictEqual(
        [...second.tracked.values()].map((row) => row.pid),
        [2100],
      );
      yield* first.leftovers;
      assert.isTrue(descendantPoll.hasLive());
      yield* second.settle;
      assert.strictEqual(reads, 3);
      assert.isFalse(descendantPoll.hasLive());
      yield* descendantPoll.poll;
      assert.strictEqual(reads, 3);
    });
  });

  it.effect("keeps other startup stderr out of the turn failure", () =>
    Effect.gen(function* () {
      const rootRefusal =
        "--dangerously-skip-permissions cannot be used with root/sudo privileges for security reasons";
      const startupFailureMessage = (stderr: string) =>
        Effect.gen(function* () {
          const cli = fakeClaudeCli(`printf '%s\\n' '${stderr}' >&2\nexit 1`);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() =>
              NodeFS.rmSync(NodePath.dirname(cli), { recursive: true, force: true }),
            ),
          );
          const session = yield* openFakeCli(cli);
          const exit = yield* Stream.runDrain(session.messages).pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(exit));
          return Exit.isFailure(exit)
            ? makeProviderFailure({ cause: exit.cause, class: "transport_error" }).message
            : "";
        });

      const surrounded = yield* startupFailureMessage(
        `token=sk-private-123\n${rootRefusal}\nat /home/private/settings.json`,
      );
      assert.include(surrounded, rootRefusal);
      assert.notInclude(surrounded, "sk-private-123");
      assert.notInclude(surrounded, "/home/private");

      const unknown = yield* startupFailureMessage("token=sk-private-123");
      assert.notInclude(unknown, "sk-private-123");
      assert.include(unknown, "Claude Code process exited with code 1");

      const missingConversation = yield* startupFailureMessage(
        "No conversation found with session ID: sk-private-123",
      );
      assert.include(missingConversation, "could not find this conversation");
      assert.notInclude(missingConversation, "sk-private-123");
    }).pipe(Effect.provide(realQueryRunner)),
  );

  it.effect("stops the CLI when the server that started it goes away", () =>
    Effect.gen(function* () {
      const cli = fakeClaudeCli(['dir=$(dirname "$0")', 'sleep 600 > "$dir/alive"'].join("\n"));
      const dir = NodePath.dirname(cli);
      NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "alive")]);
      const child = spawnClaudeProcessGroup({
        command: cli,
        args: [],
        cwd: dir,
        env: process.env,
        // @effect-diagnostics-next-line abortControllerInEffect:off - This crash fixture closes pipes itself; aborting on test teardown raises an unrelated process error.
        signal: new AbortController().signal,
      }) as NodeChildProcess.ChildProcess;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          try {
            signalProcessGroup(child.pid ?? 0, "SIGKILL");
          } catch {}
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }),
      );
      const alive = NodeFS.createReadStream(NodePath.join(dir, "alive"));
      const turnStarted = new Promise<void>((resolve) => alive.once("open", () => resolve()));
      const turnStopped = new Promise<void>((resolve) => alive.once("close", () => resolve()));
      alive.resume();
      yield* Effect.promise(() => turnStarted);
      for (const pipe of child.stdio) pipe?.destroy();
      yield* Effect.promise(() => turnStopped);
    }),
  );

  it.effect("enters the cwd in the child, so a missing one fails the CLI and not the spawn", () =>
    Effect.gen(function* () {
      const cli = fakeClaudeCli('pwd -P > "$(dirname "$0")/cwd"');
      const dir = NodePath.dirname(cli);
      const workspace = NodePath.join(dir, "work space");
      NodeFS.mkdirSync(workspace);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      const exitCode = (cwd: string) =>
        Effect.promise(
          () =>
            new Promise<number | null>((resolve) =>
              spawnClaudeProcessGroup({
                command: cli,
                args: [],
                cwd,
                env: process.env,
                signal: new AbortController().signal,
              }).once("exit", resolve),
            ),
        );
      assert.equal(yield* exitCode(workspace), 0);
      assert.equal(
        NodeFS.readFileSync(NodePath.join(dir, "cwd"), "utf8"),
        `${NodeFS.realpathSync(workspace)}\n`,
      );
      assert.equal(yield* exitCode(NodePath.join(dir, "missing")), 125);
    }),
  );

  it.effect("marks the CLI's jobs with its thread and counts it as an agent until it exits", () => {
    let runningAgents = 0;
    let releaseAgent!: () => void;
    const agentReleased = new Promise<void>((resolve) => (releaseAgent = resolve));
    const runner = layerQueryRunner.pipe(
      Layer.provide(
        Layer.effect(
          PortScanner.PortDiscovery,
          Effect.map(PortScanner.PortDiscovery, (scanner) => ({
            ...scanner,
            trackAgent: () => {
              runningAgents += 1;
              return () => {
                runningAgents -= 1;
                releaseAgent();
              };
            },
          })),
        ),
      ),
      Layer.provide(realPortDiscovery),
      Layer.provide(baseDeps),
    );
    return Effect.gen(function* () {
      const cli = fakeClaudeCli(
        [
          'dir=$(dirname "$0")',
          `printf '%s %s' "$${PortScanner.AGENT_THREAD_ENV}" "$CLAUDE_CODE_TASK_LIST_ID" > "$dir/thread"`,
          "cat > /dev/null",
        ].join("\n"),
      );
      const dir = NodePath.dirname(cli);
      NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "thread")]);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      const threadRead = new Promise<string>((resolve) => {
        let thread = "";
        NodeFS.createReadStream(NodePath.join(dir, "thread"), "utf8")
          .on("data", (chunk) => (thread += chunk))
          .once("end", () => resolve(thread));
      });
      const session = yield* openFakeCli(cli);
      assert.equal(yield* Effect.promise(() => threadRead), "thread-fake-cli thread-fake-cli");
      assert.equal(runningAgents, 1);
      yield* session.close;
      yield* Effect.promise(() => agentReleased);
      assert.equal(runningAgents, 0);
    }).pipe(Effect.provide(runner));
  });
});
