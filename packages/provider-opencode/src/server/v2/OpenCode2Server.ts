import { omitEnvironmentKeys } from "@cheche/provider-core/server/instanceEnvironment";
import { resolveProviderProbeTimeoutMs } from "@cheche/provider-core/server/snapshotProbe";
// One OpenCode 2 process serves all directories; share it across instance threads.
import type { OpenCodeClient } from "@opencode/client/effect";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as P from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as HttpClientError from "effect/http/HttpClientError";

import * as HostProcess from "@cheche/shared/HostProcess";
import * as OpenCodeRuntime from "../OpenCodeRuntime.ts";
import * as OpenCodeServerOwner from "../OpenCodeServerOwner.ts";
import { openCodeBackgroundCompactionConfig } from "../backgroundCompaction.ts";
import * as OpenCode2Client from "./OpenCode2Client.ts";

const INFO_TIMEOUT_MS = 5_000;

export interface OpenCode2Connection extends OpenCode2Client.OpenCode2Api {
  readonly url: string;
  readonly version: string;
  readonly external: boolean;
  /** Sanitized base shell environment for managed local servers (omitted for external servers). */
  readonly environment?: Readonly<Record<string, string>>;
  /** Only owned processes have an authoritative lifetime signal. */
  readonly processExit?: Effect.Effect<void>;
  /** Ends an owned process once its borrowers let go, and lends it to no one else. */
  readonly retire?: Effect.Effect<void>;
}

export class OpenCode2Server extends Context.Service<
  OpenCode2Server,
  {
    readonly withConnection: <A, E, R>(
      use: (connection: OpenCode2Connection) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | OpenCodeRuntime.OpenCodeRuntimeError, R>;
    /** Drops a configured server's verified connection, so the next use reads its version again. */
    readonly forget: Effect.Effect<void>;
    /** Each newly verified connection; borrowing a running server publishes nothing. */
    readonly connections: Stream.Stream<OpenCode2Connection>;
  }
>()("@cheche/provider-opencode/server/v2/OpenCode2Server") {}

/**
 * OpenCode 2 always requires one and prints a generated one to stdout
 * otherwise, so Che supplies its own and keeps it in memory.
 */
const generatePassword = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const bytes = yield* random.randomBytes(32);
  return Redacted.make(Base64Url.encode(bytes), { label: "OPENCODE_PASSWORD" });
});

const WINDOWS_OPENCODE_PASSWORD_KEYS = new Set(["opencode_server_password", "opencode_password"]);
const OPENCODE_SHELL_OMITTED_KEYS = new Set([
  "OPENCODE_PASSWORD",
  "OPENCODE_SERVER_PASSWORD",
  "OPENCODE_CONFIG_CONTENT",
  "ELECTRON_RUN_AS_NODE",
]);

/** Clean base process environment for local OpenCode 2 shell sessions. */
const shellBaseEnvironment = (
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Readonly<Record<string, string>> =>
  omitEnvironmentKeys(environment, OPENCODE_SHELL_OMITTED_KEYS, platform) as Record<string, string>;

/** OPENCODE_PASSWORD overrides OPENCODE_SERVER_PASSWORD; drop inherited password variables. */
const serverEnvironment = (
  environment: NodeJS.ProcessEnv,
  password: Redacted.Redacted,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv => {
  const base =
    platform === "win32"
      ? Object.fromEntries(
          Object.entries(environment).filter(
            ([key]) => !WINDOWS_OPENCODE_PASSWORD_KEYS.has(key.toLowerCase()),
          ),
        )
      : (({ OPENCODE_SERVER_PASSWORD: _inherited, OPENCODE_PASSWORD: _password, ...rest }) => rest)(
          environment,
        );
  return { ...base, OPENCODE_PASSWORD: Redacted.value(password) };
};

export const httpFailureOf = (cause: unknown): HttpClientError.HttpClientError | undefined => {
  if (HttpClientError.isHttpClientError(cause)) return cause;
  if (
    P.isTagged(cause, "ClientError") &&
    P.hasProperty(cause, "cause") &&
    HttpClientError.isHttpClientError(cause.cause)
  ) {
    return cause.cause;
  }
  return undefined;
};

// Empty 401s still reject passwords; undecodable 2xx may be 1.x HTML, not OpenCode 2.
const describeInfoFailure = (cause: unknown) => {
  const failure = httpFailureOf(cause);
  if (failure?.reason._tag === "TransportError") {
    return "Could not reach the OpenCode server.";
  }
  const status = failure?.response?.status;
  if (status === 401) return "The OpenCode server rejected the server password.";
  if (status !== undefined && (status < 200 || status >= 300)) {
    return `The OpenCode server returned HTTP ${status}.`;
  }
  return "The server is not an OpenCode 2 server.";
};

/** Only server info proves readiness; keep credential-bearing failure details out of client text. */
const verifyServer = (client: OpenCodeClient, environment?: NodeJS.ProcessEnv) =>
  client.server.info().pipe(
    Effect.timeoutOrElse({
      duration: resolveProviderProbeTimeoutMs("opencode", INFO_TIMEOUT_MS, environment),
      orElse: () =>
        Effect.fail(
          new OpenCodeRuntime.OpenCodeRuntimeError({
            operation: "server.info",
            detail: "Timed out waiting for the OpenCode server.",
          }),
        ),
    }),
    Effect.catchTags({
      UnauthorizedError: (cause) =>
        Effect.fail(
          new OpenCodeRuntime.OpenCodeRuntimeError({
            operation: "server.info",
            detail: "The OpenCode server rejected the server password.",
            cause,
          }),
        ),
    }),
    Effect.mapError((cause) =>
      OpenCodeRuntime.isOpenCodeRuntimeError(cause)
        ? cause
        : new OpenCodeRuntime.OpenCodeRuntimeError({
            operation: "server.info",
            detail: describeInfoFailure(cause),
            cause,
          }),
    ),
    Effect.map((info) => info.version),
  );

export const make = Effect.fn("OpenCode2Server.make")(function* (input: {
  readonly binaryPath: string | (() => string);
  readonly serverUrl: string;
  readonly serverPassword: string;
  readonly directory: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly backgroundCompaction?: {
    readonly current: Effect.Effect<{
      readonly enabled: boolean;
      readonly version: string | undefined;
    }>;
    readonly changes: Stream.Stream<boolean>;
  };
}) {
  const opencode = yield* OpenCode2Client.OpenCode2Client;
  const connectTo = Effect.fn("OpenCode2Server.connectTo")(function* (
    url: string,
    password: Redacted.Redacted,
    external: boolean,
    baseShellEnv?: Readonly<Record<string, string>>,
  ) {
    const api = yield* opencode.connect({ baseUrl: url, password });
    const version = yield* verifyServer(api.client, input.environment);
    return {
      ...api,
      url,
      version,
      external,
      ...(baseShellEnv !== undefined ? { environment: baseShellEnv } : {}),
    } satisfies OpenCode2Connection;
  });
  let latest: OpenCode2Connection | undefined;
  const verified = yield* Effect.acquireRelease(
    PubSub.unbounded<OpenCode2Connection>(),
    PubSub.shutdown,
  );
  const connections = Stream.fromPubSub(verified);
  const remember = (connection: OpenCode2Connection) =>
    Effect.suspend(() => {
      latest = connection;
      return PubSub.publish(verified, connection);
    }).pipe(Effect.as(connection.version));

  const serverUrl = input.serverUrl.trim();
  if (serverUrl.length > 0) {
    const connect = connectTo(serverUrl, Redacted.make(input.serverPassword), true).pipe(
      Effect.tap(remember),
    );
    const service = OpenCode2Server.of({
      withConnection: Effect.fn("OpenCode2Server.withConnection")(function (use) {
        return Effect.suspend(() => (latest === undefined ? connect : Effect.succeed(latest))).pipe(
          Effect.flatMap(use),
        );
      }),
      forget: Effect.sync(() => {
        latest = undefined;
      }),
      connections,
    });
    return {
      ...service,
      withRunningConnection: service.withConnection,
      closeIdle: Effect.void,
      retireWhenIdle: Effect.void,
    };
  }

  const platform = yield* HostProcess.Platform;
  const password = yield* generatePassword;
  const baseShellEnv = shellBaseEnvironment(input.environment, platform);
  const environment = serverEnvironment(input.environment, password, platform);
  let applied: boolean | undefined;
  const owner = yield* OpenCodeServerOwner.make({
    binaryPath: input.binaryPath,
    directory: input.directory,
    environmentAtLaunch: Effect.gen(function* () {
      if (!input.backgroundCompaction) return environment;
      const settings = yield* input.backgroundCompaction.current;
      const disabled = openCodeBackgroundCompactionConfig({
        version: settings.version,
        enabled: false,
        content: environment.OPENCODE_CONFIG_CONTENT,
      });
      applied = disabled === undefined ? undefined : settings.enabled;
      return settings.enabled || disabled === undefined
        ? environment
        : { ...environment, OPENCODE_CONFIG_CONTENT: disabled };
    }),
    verify: (url) => connectTo(url, password, false, baseShellEnv).pipe(Effect.flatMap(remember)),
  });
  if (input.backgroundCompaction) {
    yield* input.backgroundCompaction.changes.pipe(
      Stream.changes,
      Stream.runForEach((enabled) =>
        applied !== undefined && applied !== enabled ? owner.retireWhenIdle : Effect.void,
      ),
      Effect.forkScoped,
    );
  }
  const useVerified =
    <A, E, R>(use: (connection: OpenCode2Connection) => Effect.Effect<A, E, R>) =>
    (server: OpenCodeRuntime.OpenCodeServerProcess) =>
      latest?.url === server.url
        ? use({
            ...latest,
            processExit: server.exitCode.pipe(Effect.asVoid),
            retire: owner.retire(server),
          })
        : Effect.die(new Error("OpenCode 2 server was lent before verification."));
  const service = OpenCode2Server.of({
    withConnection: Effect.fn("OpenCode2Server.withConnection")(function (use) {
      return owner.withServer(useVerified(use));
    }),
    // Keep `latest` while a borrowed server stays alive; when closeIdle stops it, the next start re-verifies.
    forget: owner.closeIdle ?? Effect.void,
    connections,
  });
  return {
    ...service,
    withRunningConnection: <A, E, R>(
      use: (connection: OpenCode2Connection) => Effect.Effect<A, E, R>,
    ) => owner.withRunningServer(useVerified(use)),
    closeIdle: owner.closeIdle ?? Effect.void,
    retireWhenIdle: owner.retireWhenIdle,
  };
});
