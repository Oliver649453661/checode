import { assert, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import * as CodexSchema from "./schema.ts";

const isGetAccountResponse = Schema.is(CodexSchema.V2GetAccountResponse);
const isThreadReadResponse = Schema.is(CodexSchema.V2ThreadReadResponse);
const isThreadResumeResponse = Schema.is(CodexSchema.V2ThreadResumeResponse);
const isThreadForkResponse = Schema.is(CodexSchema.V2ThreadForkResponse);
const isTurnCompletedNotification = Schema.is(CodexSchema.V2TurnCompletedNotification);
const decodeThreadResumeResponse = Schema.decodeUnknownSync(CodexSchema.V2ThreadResumeResponse);
const decodeThreadItem = Schema.decodeUnknownSync(CodexSchema.V2ThreadItem);

const makeThreadResponse = (turns: ReadonlyArray<unknown>, cliVersion = "0.162.0") => ({
  approvalPolicy: "never",
  approvalsReviewer: "user",
  cwd: "/tmp/project",
  model: "gpt-5.6-sol",
  modelProvider: "openai",
  sandbox: { type: "dangerFullAccess" },
  thread: {
    cliVersion,
    createdAt: 0,
    updatedAt: 0,
    cwd: "/tmp/project",
    ephemeral: false,
    id: "thread-1",
    modelProvider: "openai",
    preview: "",
    projectId: null,
    sessionId: "session-1",
    source: "cli",
    status: { type: "idle" },
    turns,
  },
});

it("accepts generated images identified by fileId without inline result", () => {
  const item = {
    type: "imageGeneration",
    id: "image-1",
    status: "completed",
    fileId: "file-1",
    savedPath: "/tmp/generated.png",
    revisedPrompt: null,
  } as const;
  assert.deepEqual(decodeThreadItem(item), item);
});

it("keeps partial answers in notifications and persisted thread histories", () => {
  const item = {
    type: "agentMessage",
    id: "partial-1",
    text: "A stable answer before more tool work.",
    phase: "partial_answer",
  } as const;
  assert.deepEqual(decodeThreadItem(item), item);
  const response = makeThreadResponse([{ id: "turn-1", status: "completed", items: [item] }]);
  assert.equal(isThreadForkResponse(response), true);
  assert.equal(isThreadResumeResponse(response), true);
  assert.equal(isThreadReadResponse({ thread: response.thread }), true);
});

it("accepts Codex misalignment policy errors for thread responses", () => {
  const failedTurn = {
    error: {
      codexErrorInfo: "misalignmentPolicyViolation",
      message: "Misalignment policy violation",
    },
    id: "turn-1",
    items: [],
    status: "failed",
  };
  const resumeLikeResponse = makeThreadResponse([failedTurn], "0.150.0");
  assert.equal(isThreadReadResponse({ thread: resumeLikeResponse.thread }), true);
  assert.equal(isThreadResumeResponse(resumeLikeResponse), true);
  assert.equal(isThreadForkResponse(resumeLikeResponse), true);
  const decodedResume = decodeThreadResumeResponse(resumeLikeResponse);
  assert.equal(decodedResume.thread.turns[0]?.error?.codexErrorInfo, "misalignmentPolicyViolation");
  assert.equal(isTurnCompletedNotification({ threadId: "thread-1", turn: failedTurn }), true);
});

it("accepts account plan slugs newer than the pinned protocol", () => {
  for (const planType of ["self_serve_business_prolite", "some_future_plan"]) {
    const accountResponse = {
      account: {
        email: "user@example.com",
        planType,
        type: "chatgpt",
      },
      requiresOpenaiAuth: true,
    };

    assert.equal(isGetAccountResponse(accountResponse), true);
  }
});

it("accepts a Google Cloud account, which the pinned protocol does not list", () => {
  assert.equal(isGetAccountResponse({ account: { type: "gcp" }, requiresOpenaiAuth: false }), true);
});
