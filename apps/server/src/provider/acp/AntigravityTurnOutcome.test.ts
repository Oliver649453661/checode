import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as EffectAcpSchema from "effect-acp/compat";
import type { OrchestrationV2ProviderFailure } from "@cheche/contracts";

import { watchAntigravityPromptOutcome } from "./AntigravityTurnOutcome.ts";

const USER_INPUT = 14;
const PLANNER_RESPONSE = 15;
const TOOL = 8;
const ERROR_MESSAGE = 17;

const errorPayload = (error: string) =>
  Buffer.concat([
    Buffer.from([0x0a, 0x24]),
    Buffer.from(
      `Agent execution terminated due to error.\u0012agent executor error: ${error}: ${error}\n(1) attached stack trace\n  -- stack trace:`,
    ),
  ]);
const QUOTA_ERROR = errorPayload(
  "Error 429, Message: Quota exhausted for test model., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:42s] map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:googleapis.com metadata:map[quotaResetDelay:3600s quotaResetTimeStamp:soon] reason:QUOTA_EXHAUSTED]]",
);
const RATE_LIMIT_ERROR = errorPayload(
  "Error 429, Message: Resource has been exhausted (e.g. check quota)., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:cloudcode-pa.googleapis.com reason:RATE_LIMIT_EXCEEDED] map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:42s]]",
);
const RETIRED_QUOTA_ERROR = errorPayload(
  "Error 429, Message: Quota exhausted for test model., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:googleapis.com metadata:map[quotaResetDelay:3600s quotaResetTimeStamp:2026-11-09T01:05:00Z] reason:QUOTA_EXHAUSTED]]",
);
const STATUS_QUOTA_ERROR = Buffer.concat([
  Buffer.from([0x12, 0x6e]),
  Buffer.from("RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 4m42s."),
]);
const jsonQuotaError = (metadata: Record<string, string>) =>
  errorPayload(
    `RESOURCE_EXHAUSTED (code 429): Quota exhausted for test model.\u001aHTTP 429 Too Many Requests\n\n${JSON.stringify(
      {
        error: {
          code: 429,
          details: [
            {
              "@type": "type.googleapis.com/google.rpc.ErrorInfo",
              domain: "cloudcode-pa.googleapis.com",
              metadata,
              reason: "QUOTA_EXHAUSTED",
            },
            { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "42s" },
          ],
          message: "Quota exhausted for test model.",
          status: "RESOURCE_EXHAUSTED",
        },
      },
      null,
      2,
    )}\n`,
  );
const INVALID_ARGUMENT_ERROR = errorPayload(
  "Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
);
const BAD_GATEWAY_ERROR = errorPayload(
  "Error 502, Message: Bad Gateway: Failed to connect to backend API, Status: 502 Bad Gateway, Details: []",
);
const NOT_FOUND_ERROR = errorPayload(
  "Error 404, Message: Requested entity was not found., Status: NOT_FOUND, Details: []",
);
const REQUEST_EOF_ERROR = Buffer.from(
  'API error (attempt 1): request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": EOF2&419c72e6-5854-4d01-8691-a181bc37a8e0-1',
);
const WINDOWS_CONN_RESET_ERROR = Buffer.from(
  "API error (attempt 1): stream reading error: read tcp 127.0.0.1:51000->127.0.0.1:7897: wsarecv: 远程主机强迫关闭了一个现有的连接。",
);
const STREAM_IDLE_TIMEOUT_ERROR = Buffer.from(
  "API error (attempt 1): request failed: stream idle timeout (5m0s): context deadline exceeded2(5a73b415-4a99-488e-8134-6f9bbc556d6f-213",
);
const INVALID_SIGNATURE_ERROR = errorPayload(
  'Error 400, Message: {"type":"error","error":{"type":"invalid_request_error","message":"messages.3.content.0: Invalid `signature` in `thinking` block"}}, Status: INVALID_ARGUMENT, Details: []',
);
const MEDIA_BUDGET_ERROR = errorPayload(
  "generating and executing: resolving message[47] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824",
);
const VERIFICATION_URL =
  "https://accounts.google.com/v3/signin/continue?plt=fixture&flowName=GlifWebSignIn";
const verificationError = (url: string) =>
  errorPayload(
    `Verification Required\u0012PERMISSION_DENIED (code 403): Verify your account to continue.\u001aHTTP 403 Forbidden\n\n${JSON.stringify(
      {
        error: {
          code: 403,
          details: [
            {
              "@type": "type.googleapis.com/google.rpc.ErrorInfo",
              domain: "cloudcode-pa.googleapis.com",
              metadata: { validation_url: url },
              reason: "VALIDATION_REQUIRED",
            },
          ],
          message: "Verify your account to continue.",
          status: "PERMISSION_DENIED",
        },
      },
    )}\n`,
  );
const reusable = (failure: OrchestrationV2ProviderFailure) =>
  ({ failure, threadDisposition: "reusable" }) as const;
const failureOf = <A>(outcome: A | "completed") =>
  outcome === "completed" ? assert.fail("expected no completed outcome") : outcome;

describe("watchAntigravityPromptOutcome", () => {
  it.effect("fails only turns whose own steps end in an upstream error", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fs.makeTempDirectoryScoped();
      const sessionId = "e6aba774-5472-4277-b6ee-27b2e05570a7";
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fs.makeDirectory(conversations, { recursive: true });
      let nextIndex = 0;
      const appendSteps = (steps: ReadonlyArray<readonly [number, Uint8Array]>) => {
        const database = new NodeSqlite.DatabaseSync(path.join(conversations, `${sessionId}.db`));
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
          );
          const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?)");
          for (const [type, payload] of steps) insert.run(nextIndex++, type, payload);
        } finally {
          database.close();
        }
      };
      const turn = (
        steps: ReadonlyArray<readonly [number, Uint8Array]>,
        result: EffectAcpSchema.PromptResponse = { stopReason: "end_turn" },
        options?: { readonly retired?: boolean },
      ) =>
        Effect.gen(function* () {
          const check = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
          appendSteps(steps);
          return failureOf(yield* check(result, options));
        });
      const input = Buffer.from("Run the fixture.");
      const reply = Buffer.from("FIXTURE_OK");

      assert.isUndefined(
        yield* turn([
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
        ]),
      );
      // Quota parsing: unparsable reset timestamp must not hide quotaResetDelay, which outranks retryDelay.
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, QUOTA_ERROR],
        ]),
        reusable({
          class: "usage_limit",
          message: "You have reached your Antigravity quota for this period.",
          code: "RESOURCE_EXHAUSTED",
          retryable: true,
          resetAt: "1970-01-01T01:00:00.000Z",
        }),
      );
      assert.deepInclude(
        (yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, STATUS_QUOTA_ERROR],
        ]))?.failure,
        { class: "usage_limit", resetAt: "1970-01-01T00:04:42.000Z" },
      );
      assert.equal(
        (yield* turn([
          [USER_INPUT, input],
          [
            ERROR_MESSAGE,
            jsonQuotaError({
              quotaResetDelay: "3600s",
              quotaResetTimeStamp: "2026-11-09T01:05:00Z",
            }),
          ],
        ]))?.failure.resetAt,
        "2026-11-09T01:05:00.000Z",
      );
      assert.equal(
        (yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, jsonQuotaError({ quotaResetDelay: "3600s" })],
        ]))?.failure.resetAt,
        "1970-01-01T01:00:00.000Z",
      );
      assert.equal(
        (yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, jsonQuotaError({})],
        ]))?.failure.resetAt,
        "1970-01-01T00:00:42.000Z",
      );
      // A quoted quota notice in a planner reply is ignored.
      assert.isUndefined(
        yield* turn([
          [USER_INPUT, input],
          [PLANNER_RESPONSE, Buffer.from("Usage Limit Reached: quota exhausted.")],
        ]),
      );
      assert.deepInclude(
        (yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, RATE_LIMIT_ERROR],
        ]))?.failure,
        { class: "usage_limit", retryable: true, resetAt: "1970-01-01T00:00:42.000Z" },
      );
      assert.deepInclude(
        (yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, INVALID_ARGUMENT_ERROR],
        ]))?.failure,
        { class: "provider_error", code: "INVALID_ARGUMENT", retryable: false },
      );
      assert.deepInclude(
        (yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, BAD_GATEWAY_ERROR],
        ]))?.failure,
        { class: "provider_error", retryable: true },
      );
      // Retired prompts drop relative reset times and keep absolute timestamps.
      assert.isUndefined(
        (yield* turn(
          [
            [USER_INPUT, input],
            [ERROR_MESSAGE, RATE_LIMIT_ERROR],
          ],
          undefined,
          { retired: true },
        ))?.failure.resetAt,
      );
      assert.equal(
        (yield* turn(
          [
            [USER_INPUT, input],
            [ERROR_MESSAGE, RETIRED_QUOTA_ERROR],
          ],
          undefined,
          { retired: true },
        ))?.failure.resetAt,
        "2026-11-09T01:05:00.000Z",
      );
      // 404 and transport drops auto-resume only after the turn reached the model.
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
          [TOOL, reply],
          [ERROR_MESSAGE, NOT_FOUND_ERROR],
        ]),
        {
          ...reusable({
            class: "provider_error",
            message: "Requested entity was not found.",
            code: "NOT_FOUND",
            retryable: true,
          }),
          resumeWith: "continue",
        },
      );
      assert.equal(
        (yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, NOT_FOUND_ERROR],
        ]))?.failure.retryable,
        false,
      );
      for (const error of [REQUEST_EOF_ERROR, WINDOWS_CONN_RESET_ERROR]) {
        assert.deepInclude(
          yield* turn([
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
            [TOOL, reply],
            [ERROR_MESSAGE, error],
          ]),
          {
            resumeWith: "continue",
            failure: {
              class: "transport_error",
              message: "There was a network issue connecting to Antigravity. Retry this turn.",
              code: "NETWORK_ERROR",
              retryable: true,
            },
          },
        );
      }
      assert.notProperty(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, REQUEST_EOF_ERROR],
        ]),
        "resumeWith",
      );
      assert.deepInclude(
        yield* turn([
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
          [ERROR_MESSAGE, STREAM_IDLE_TIMEOUT_ERROR],
        ]),
        {
          resumeWith: "continue",
          failure: {
            class: "transport_error",
            message:
              "Antigravity timed out waiting for a response from the server. Retry this turn.",
            code: "STREAM_IDLE_TIMEOUT",
            retryable: true,
          },
        },
      );
      assert.deepInclude(
        (yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, errorPayload("unexpected planner state transition")],
        ]))?.failure,
        { class: "provider_error", code: null, retryable: null },
      );

      // Prompt-steer reads its own tail step while preserving earlier model-answered state.
      const steered = (
        before: ReadonlyArray<readonly [number, Uint8Array]>,
        after: ReadonlyArray<readonly [number, Uint8Array]>,
      ) =>
        Effect.gen(function* () {
          const start = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
          appendSteps(before);
          const check = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId, start);
          appendSteps(after);
          return failureOf(yield* check({ stopReason: "end_turn" }));
        });
      assert.equal(
        (yield* steered(
          [
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
          ],
          [
            [USER_INPUT, input],
            [ERROR_MESSAGE, NOT_FOUND_ERROR],
          ],
        ))?.resumeWith,
        "continue",
      );
      assert.isUndefined(
        yield* steered(
          [
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
            [ERROR_MESSAGE, NOT_FOUND_ERROR],
          ],
          [
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
          ],
        ),
      );

      // Verification links accept only trusted Google HTTPS origins without control characters.
      for (const [url, accepted] of [
        [VERIFICATION_URL, true],
        ["https://accounts.google.com.example.invalid/v3/signin/continue?plt=fixture", false],
        ["https://accounts.google.com/v3/signin/continue?plt=fixture\u0007", false],
      ] as const) {
        assert.deepEqual(
          yield* turn([
            [USER_INPUT, input],
            [ERROR_MESSAGE, verificationError(url)],
          ]),
          reusable({
            class: "permission_error",
            message: "Verify your Google account, then retry this turn.",
            code: "VALIDATION_REQUIRED",
            retryable: false,
            ...(accepted ? { verificationUrl: url } : {}),
          }),
        );
      }
      assert.isUndefined(yield* turn([[PLANNER_RESPONSE, verificationError(VERIFICATION_URL)]]));

      // Unrecoverable history corruption marks the thread broken.
      for (const [error, code] of [
        [INVALID_SIGNATURE_ERROR, "INVALID_THINKING_SIGNATURE"],
        [MEDIA_BUDGET_ERROR, "INLINE_MEDIA_BUDGET_EXCEEDED"],
      ] as const) {
        const outcome = yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, error],
        ]);
        assert.equal(outcome?.failure.code, code);
        assert.equal(outcome?.threadDisposition, "broken");
      }
      assert.deepEqual(
        yield* turn([], { stopReason: "refusal" }),
        reusable({
          class: "usage_limit",
          message: "You have reached your Antigravity quota for this period.",
          code: "QUOTA_EXHAUSTED",
          retryable: true,
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "marks a retired prompt completed only for a final DONE planner response without tool calls",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped();
        const sessionId = "b8c4a0d2-3d17-42b0-9a14-0e7d6c5b4a32";
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(conversations, { recursive: true });
        const varint = (value: number) => {
          const bytes: number[] = [];
          let remaining = value;
          do {
            let byte = remaining & 0x7f;
            remaining >>>= 7;
            if (remaining > 0) byte |= 0x80;
            bytes.push(byte);
          } while (remaining > 0);
          return Buffer.from(bytes);
        };
        const protoField = (field: number, body: Uint8Array) =>
          Buffer.concat([varint((field << 3) | 2), varint(body.length), body]);
        const finalPlanner = protoField(20, protoField(1, Buffer.from("All done.")));
        const toolCallPlanner = protoField(
          20,
          Buffer.concat([
            protoField(1, Buffer.from("Running command.")),
            protoField(7, protoField(1, Buffer.from("call_1"))),
          ]),
        );
        let nextIndex = 0;
        const runRetired = (steps: ReadonlyArray<readonly [number, number, number, Uint8Array]>) =>
          Effect.gen(function* () {
            const check = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
            const database = new NodeSqlite.DatabaseSync(
              path.join(conversations, `${sessionId}.db`),
            );
            try {
              database.exec(
                "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
              );
              const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?, ?, ?)");
              for (const [type, status, format, payload] of steps) {
                insert.run(nextIndex++, type, status, format, payload);
              }
            } finally {
              database.close();
            }
            return yield* check({ stopReason: "end_turn" }, { retired: true });
          });

        assert.equal(
          yield* runRetired([
            [USER_INPUT, 3, 0, Buffer.from("Continue")],
            [PLANNER_RESPONSE, 3, 0, finalPlanner],
          ]),
          "completed",
        );
        assert.isUndefined(
          yield* runRetired([
            [USER_INPUT, 3, 0, Buffer.from("Run command")],
            [PLANNER_RESPONSE, 3, 0, toolCallPlanner],
          ]),
        );
        assert.isUndefined(
          yield* runRetired([
            [USER_INPUT, 3, 0, Buffer.from("Still thinking")],
            [PLANNER_RESPONSE, 2, 0, finalPlanner],
          ]),
        );

        const blank = protoField(1, Buffer.from("\n"));
        const thought = protoField(3, Buffer.from("Let me think."));
        const runLive = (payload: Uint8Array) =>
          Effect.gen(function* () {
            const check = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
            const database = new NodeSqlite.DatabaseSync(
              path.join(conversations, `${sessionId}.db`),
            );
            try {
              const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?, ?, ?)");
              insert.run(nextIndex++, USER_INPUT, 3, 0, Buffer.from("Continue"));
              insert.run(nextIndex++, PLANNER_RESPONSE, 3, 0, payload);
            } finally {
              database.close();
            }
            return yield* check({ stopReason: "end_turn" }, { retired: false });
          });

        const blankOutcome = yield* runLive(protoField(20, Buffer.concat([blank, thought])));
        assert.isObject(blankOutcome);
        if (typeof blankOutcome === "object" && blankOutcome !== null) {
          assert.equal(blankOutcome.failure.code, "EMPTY_RESPONSE");
          assert.equal(blankOutcome.failure.retryable, true);
          assert.equal(blankOutcome.threadDisposition, "reusable");
        }
        for (const payload of [
          finalPlanner,
          protoField(20, Buffer.concat([blank, protoField(7, protoField(1, Buffer.from("call")))])),
          protoField(20, thought),
        ]) {
          assert.isUndefined(yield* runLive(payload));
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
