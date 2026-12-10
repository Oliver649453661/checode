import * as NodeUtil from "node:util";
import { ProviderSetupError, type ProviderInstanceId } from "@cheche/contracts";
import * as PtyAdapter from "@cheche/shared/PtyAdapter";
import { resolveSpawnCommand } from "@cheche/shared/shell";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type { ProviderAuthFlowContext } from "./providerAuthFlow.ts";

const TERMINAL_URL_PATTERN = /https?:\/\/[^\s"'<>]+/gu;
const TRAILING_URL_PUNCTUATION = /[.,;:!?)\]}]+$/u;
const MAX_SIGN_IN_URL_LENGTH = 16_384;
const MAX_FAILURE_LINES = 4;
const MAX_FAILURE_CHARS = 240;

export function extractLatestTerminalSignInUrl(output: string): string | undefined {
  const clean = NodeUtil.stripVTControlCharacters(output);
  let latest: string | undefined;
  for (const match of clean.matchAll(TERMINAL_URL_PATTERN)) {
    const candidate = match[0].replace(TRAILING_URL_PUNCTUATION, "").trim();
    if (
      candidate.length > 0 &&
      candidate.length <= MAX_SIGN_IN_URL_LENGTH &&
      URL.canParse(candidate)
    ) {
      const protocol = new URL(candidate).protocol;
      if (protocol === "https:" || protocol === "http:") {
        latest = candidate;
      }
    }
  }
  return latest;
}

export function lastTerminalOutputSummary(output: string): string {
  const text = NodeUtil.stripVTControlCharacters(output)
    .split("\n")
    .map((line) => line.trimEnd())
    .map((line) => line.slice(line.lastIndexOf("\r") + 1).trim())
    .filter((line) => line.length > 0)
    .slice(-MAX_FAILURE_LINES)
    .join(" ");
  return text.length <= MAX_FAILURE_CHARS
    ? text
    : `…${text.slice(-(MAX_FAILURE_CHARS - 1)).trimStart()}`;
}

export const runProviderAuthTerminal = Effect.fn("ProviderAuthTerminal.run")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly context: ProviderAuthFlowContext;
  readonly pty: typeof PtyAdapter.PtyAdapter.Service;
  readonly command: Omit<PtyAdapter.PtySpawnInput, "cols" | "rows">;
  readonly signInUrl?: (output: string) => string | undefined;
  readonly allowNonZeroExit?: boolean;
  readonly failureDetail: (output: string) => string;
}) {
  const failure = (operation: string, detail: string) =>
    new ProviderSetupError({ instanceId: options.instanceId, operation, detail });
  const exited = yield* Deferred.make<number>();
  const output = yield* Queue.sliding<string>(64);
  const resolved = yield* resolveSpawnCommand(options.command.shell, options.command.args ?? [], {
    env: options.command.env,
    bypassNpmShim: true,
  });
  const spawnCommand = resolved.shell
    ? {
        shell: options.command.shell,
        args: options.command.args ?? [],
      }
    : {
        shell: resolved.command,
        args: [...resolved.args],
      };
  const child = yield* Effect.acquireRelease(
    options.pty
      .spawn({ ...options.command, ...spawnCommand, cols: 80, rows: 24 })
      .pipe(
        Effect.mapError(() => failure("start", "Could not open the provider sign-in terminal.")),
      ),
    (process) =>
      Effect.sync(() => {
        try {
          process.kill();
        } catch {}
      }),
  );
  // Keep the last diagnostic even if the child exits before its output queue drains.
  let printed = "";
  const offData = child.onData((data) => {
    printed = (printed + data).slice(-4_096);
    Queue.offerUnsafe(output, data.slice(-16_384));
  });
  const offExit = child.onExit(({ exitCode }) =>
    Deferred.doneUnsafe(exited, Effect.succeed(exitCode)),
  );
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      offData();
      offExit();
    }),
  );
  let transcript = "";
  let offset = 0;
  let url: string | undefined;
  const publish = () =>
    options.context.setInteraction(
      {
        type: "terminal",
        id: "terminal",
        output: transcript,
        outputOffset: offset,
        ...(url ? { url } : {}),
      },
      (response) =>
        response.type === "terminal"
          ? Effect.try({
              try: () => {
                if (response.size) child.resize(response.size.cols, response.size.rows);
                if (response.data) child.write(PtyAdapter.ptyInput(response.data, response.binary));
              },
              catch: () =>
                failure("respond", "The provider sign-in terminal is no longer available."),
            })
          : Effect.void,
    );
  yield* publish();
  yield* Queue.take(output).pipe(
    Effect.flatMap((data) => {
      offset += data.length;
      transcript = (transcript + data).slice(-16_384);
      const detectedUrl = options.signInUrl?.(transcript);
      if (detectedUrl) url = detectedUrl;
      return publish();
    }),
    Effect.forever,
    Effect.forkScoped,
  );
  const exitCode = yield* Deferred.await(exited);
  if (exitCode !== 0 && !options.allowNonZeroExit)
    return yield* failure("start", options.failureDetail(printed));
});
