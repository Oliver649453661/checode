import { assert, it } from "@effect/vitest";
import {
  type McpServerConfig,
  type ResolvedMcpServer,
  ProjectId,
  McpServerName,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
} from "@cheche/contracts";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as McpClientOAuth from "../mcp/McpClientOAuth.ts";
import * as McpGateway from "../mcp/McpGateway.ts";
import * as McpSignInNotices from "../mcp/McpSignInNotices.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpSignIn from "./McpSignIn.ts";

const threadId = ThreadId.make("thread-a");
const providerThreadId = ProviderThreadId.make("provider-thread-a");
const providerSessionId = ProviderSessionId.make("provider-session-a");
const claude = ProviderInstanceId.make("claudeAgent");
const input = { threadId, providerThreadId, server: McpServerName.make("logs") };
const callbackUrl = "http://127.0.0.1:4000/callback?code=c";
const logs = {
  enabled: true,
  transport: {
    type: "http" as const,
    url: "https://logs.example/mcp",
    headers: [{ name: "X-Api-Key", value: "header-secret", sensitive: true }],
    oauth: { clientId: "client", clientSecret: { value: "client-secret", sensitive: true } },
  },
};
const setup = ({
  untrusted = false,
  projectServer,
  extraServers = {},
}: {
  untrusted?: boolean;
  projectServer?: McpServerConfig;
  extraServers?: Record<string, McpServerConfig>;
} = {}) => {
  const grantOf = (server: ResolvedMcpServer) =>
    `${server.name}\n${server.transport.type === "http" ? (server.transport.oauth?.clientId ?? "") : ""}`;
  const signedIn = new Set<string>();
  const layer = McpSignIn.layer.pipe(
    Layer.provide(Layer.mock(McpSignInNotices.McpSignInNotices)({})),
    Layer.provide(
      Layer.mock(McpGateway.McpGateway)({
        routes: () => Effect.succeed(true),
        signInTarget: () => Effect.succeed({ name: input.server, transport: logs.transport }),
        serverChanged: () => Effect.void,
        threadsOffering: () => Effect.succeed([]),
      }),
    ),
    Layer.provide(
      Layer.mock(McpClientOAuth.McpClientOAuth)({
        start: (server) =>
          untrusted
            ? Effect.fail(
                new McpClientOAuth.McpClientOAuthError({
                  server: server.name,
                  detail: "Untrusted destination",
                  untrusted: true,
                }),
              )
            : Effect.succeed({ authorizationUrl: "https://logs.example/authorize" }),
        status: () => Effect.succeed("signedOut" as const),
        holdsToken: (server) => Effect.succeed(signedIn.has(grantOf(server))),
        complete: (server) => Effect.sync(() => void signedIn.add(grantOf(server))),
        signOut: (server) => Effect.sync(() => void signedIn.delete(grantOf(server))),
      }),
    ),
    Layer.provide(
      ServerSettings.ServerSettingsService.layerTest({
        mcpGatewayEnabled: true,
        projectSettingsOverrides: projectServer
          ? { [ProjectId.make("project-a")]: { mcpServers: { logs: projectServer } } }
          : {},
        mcpServers: { logs, ...extraServers },
      }),
    ),
    Layer.provide(
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getThreadShell: () =>
          Effect.succeed({ projectId: null, toolOverrides: undefined } as never),
      }),
    ),
    Layer.provide(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadRecords: () =>
          Effect.succeed({
            providerThreads: [
              { id: providerThreadId, providerSessionId, providerInstanceId: claude },
            ],
          } as never),
      }),
    ),
    Layer.provide(
      Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
        get: () =>
          Effect.succeedSome({
            mcpSignIn: {
              start: () => Effect.succeed({ authorizationUrl: "https://agent.example/authorize" }),
              complete: () => Effect.void,
              reconnect: () => Effect.void,
            },
          } as never),
      }),
    ),
  );
  return McpSignIn.McpSignIn.pipe(Effect.provide(layer));
};
const status = (service: McpSignIn.McpSignIn["Service"]) =>
  service.gatewayServers.pipe(
    Effect.map((list) => list.servers.find((s) => s.name === "logs")?.signIn),
  );
it.effect("only the initiating thread can finish a gateway grant", () =>
  Effect.gen(function* () {
    const service = yield* setup();
    assert.equal((yield* service.start(input)).authorizationUrl, "https://logs.example/authorize");
    yield* service.complete({ ...input, threadId: ThreadId.make("other"), callbackUrl });
    assert.equal(yield* status(service), "signed-out");
    yield* service.complete({ ...input, callbackUrl });
    assert.equal(yield* status(service), "signed-in");
  }),
);
it.effect("refuses an untrusted sign-in instead of falling back to the provider", () =>
  Effect.gen(function* () {
    const service = yield* setup({ untrusted: true });
    assert.equal((yield* service.start(input).pipe(Effect.flip)).detail, "Untrusted destination");
  }),
);
it.effect("invalidates a pending gateway callback when its server is removed", () =>
  Effect.gen(function* () {
    const service = yield* setup();
    yield* service.start(input);
    yield* service.saveServer({ threadId: undefined, name: input.server, config: null });
    yield* service.complete({ ...input, callbackUrl }).pipe(Effect.flip);
    assert.equal((yield* service.start(input)).authorizationUrl, "https://agent.example/authorize");
  }),
);
it.effect(
  "never exposes credentials in summaries or signs in insecure, disabled or local servers",
  () =>
    Effect.gen(function* () {
      const service = yield* setup({
        extraServers: {
          old: {
            enabled: false,
            transport: { type: "http", url: "https://old.example/mcp", headers: [] },
          },
          plain: {
            enabled: true,
            transport: { type: "http", url: "http://plain.example/mcp", headers: [] },
          },
          files: {
            enabled: true,
            transport: {
              type: "stdio",
              command: "files-mcp",
              args: [],
              env: [{ name: "FILES_TOKEN", value: "env-secret", sensitive: true }],
            },
          },
          keyed: {
            enabled: true,
            transport: {
              type: "http",
              url: "https://keyed.example/mcp?key=${Che_TEST_MCP_KEY}",
              headers: [],
            },
          },
        },
      });
      const listed = yield* service.gatewayServers.pipe(
        Effect.provideService(HostProcess.Environment, { Che_TEST_MCP_KEY: "key-secret" }),
      );
      const keyed = listed.servers.find((server) => server.name === "keyed");
      assert.strictEqual(keyed?.summary, "https://keyed.example/mcp?key=${Che_TEST_MCP_KEY}");
      for (const secret of [
        "header-secret",
        "client-secret",
        "env-secret",
        "key-secret",
        "X-Api-Key",
      ])
        assert.notInclude(JSON.stringify(listed), secret);
      for (const name of ["old", "plain", "files"])
        yield* service.gatewaySignInStart({ server: McpServerName.make(name) }).pipe(Effect.flip);
    }),
);
it.effect(
  "retains a removed server's grant only for a project using the same address and client",
  () =>
    Effect.gen(function* () {
      for (const [projectServer, expected] of [
        [logs, "signed-in"],
        [
          { ...logs, transport: { ...logs.transport, oauth: { clientId: "project-client" } } },
          "signed-out",
        ],
        [
          { ...logs, transport: { ...logs.transport, url: "https://other.example/mcp" } },
          "signed-out",
        ],
      ] as const) {
        const service = yield* setup({ projectServer });
        const name = input.server;
        yield* service.gatewaySignInStart({ server: name });
        yield* service.gatewaySignInComplete({ server: name, callbackUrl });
        yield* service.saveServer({ threadId: undefined, name, config: null });
        yield* service.saveServer({ threadId: undefined, name, config: logs });
        assert.equal(yield* status(service), expected);
      }
    }),
);
