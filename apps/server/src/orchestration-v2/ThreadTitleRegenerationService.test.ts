import { expect, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ProviderSetupError,
  TextGenerationError,
  ThreadId,
} from "@cheche/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { AcpRequestError, AcpTransportError } from "effect-acp/errors";

import * as ServerSettings from "../serverSettings.ts";
import { TextGeneration } from "../textGeneration/TextGeneration.ts";
import { TextGeneratorRequestError } from "../textGeneration/textGeneratorDrivers.ts";
import { ProjectStoreV2 } from "./ProjectStore.ts";
import { ThreadManagementService } from "./ThreadManagementService.ts";
import * as TitleSvc from "./ThreadTitleRegenerationService.ts";

const tid = ThreadId.make("t:1");
const pid = ProjectId.make("p:1");
const rid = CommandId.make("c:1");
const mid = MessageId.make("m:1");
const ag = ProviderInstanceId.make("ag");
const setupErr = new ProviderSetupError({
  instanceId: ag,
  operation: "start",
  detail: "CLI missing.",
});
const op = "generateThreadTitle";
const tgErr = (detail: string, cause?: unknown) =>
  new TextGenerationError({ operation: op, detail, ...(cause ? { cause } : {}) });
const httpErr = (status: number) => new TextGeneratorRequestError({ detail: "err", status });
const base = { id: tid, projectId: pid, title: "New", worktreePath: null, forkedFrom: null };
const thread = { ...base, titleRegeneration: { requestId: rid } };
const msg = { id: mid, role: "user", text: "Fix ACP", attachments: [], streaming: false };
const proj = {
  get: () => Effect.succeedSome({ id: pid, title: "Che", workspaceRoot: "/w" }),
} as never;
const staticDeps = Layer.mergeAll(
  Layer.succeed(ProjectStoreV2, proj),
  ServerSettings.layerTest(),
  Layer.succeed(FileSystem.FileSystem, FileSystem.makeNoop({ exists: () => Effect.succeed(true) })),
);

const runTitle = (
  gen: (n: number) => Effect.Effect<{ readonly title: string }, TextGenerationError>,
  regen = false,
) =>
  Effect.gen(function* () {
    let attempts = 0;
    let title: unknown;
    const deps = Layer.mergeAll(
      staticDeps,
      Layer.succeed(ThreadManagementService, {
        getThreadRecords: () => Effect.succeed({ thread, messages: [msg] }),
        dispatch: (cmd: { readonly title?: unknown }) =>
          Effect.sync(() => {
            title = cmd.title;
            return { sequence: 1, storedEvents: [] };
          }),
      } as never),
      Layer.succeed(TextGeneration, { generateThreadTitle: () => gen(++attempts) } as never),
    );
    const kind = regen
      ? ({ type: "regenerate" } as const)
      : ({ type: "initial", messageId: mid } as const);
    const f = yield* TitleSvc.ThreadTitleRegenerationService.use((s) =>
      s.execute({ threadId: tid, requestId: rid, kind }),
    ).pipe(Effect.provide(TitleSvc.layer.pipe(Layer.provide(deps))), Effect.forkChild);
    yield* TestClock.adjust("10 seconds");
    yield* Fiber.join(f);
    return { attempts, title };
  });

it.effect("retries transient failures up to 2 attempts; skips wrapped setup & regenerate", () =>
  Effect.gen(function* () {
    const inv = AcpRequestError.invalidParams("Unknown model ID: gemini-3.8-pro");
    const cat = new AcpTransportError({ detail: "Could not load model catalog.", cause: inv });
    const e = tgErr(cat.detail!, cat);
    const ok = yield* runTitle((n) =>
      n === 1 ? Effect.fail(e) : Effect.succeed({ title: "Fix" }),
    );
    expect(ok).toEqual({ attempts: 2, title: "Fix" });
    const tries = (err: TextGenerationError, r = false) =>
      runTitle(() => Effect.fail(err), r).pipe(Effect.map((x) => x.attempts));
    expect(yield* tries(e)).toBe(2);
    expect(yield* tries(tgErr("Timed out."), true)).toBe(1);
    const wrapped = new AcpTransportError({ detail: setupErr.detail, cause: setupErr });
    expect(yield* tries(tgErr("Failed.", wrapped))).toBe(1);
  }),
);

it.effect("skips retries for setup, model, auth, HTTP 401/403/404, and refusal errors", () =>
  Effect.gen(function* () {
    const cases: ReadonlyArray<readonly [string, string, unknown?]> = [
      ["ProviderSetupError", "Failed.", setupErr],
      ["AcpModelSelectionError", "Bad model.", { _tag: "AcpModelSelectionError", model: "bad" }],
      ["JSON-RPC -32000", "Auth.", AcpRequestError.authRequired()],
      ["HTTP 401", "Rejected.", httpErr(401)],
      ["HTTP 403", "Forbidden.", { statusCode: 403, message: "Forbidden" }],
      ["HTTP 404", "Not found.", httpErr(404)],
      ["disabled", "Provider is disabled in settings."],
      ["refusal", "Antigravity unavailable for global hooks or MCP configuration."],
    ];
    for (const [label, d, c] of cases) {
      expect((yield* runTitle(() => Effect.fail(tgErr(d, c)))).attempts, label).toBe(1);
    }
  }),
);
