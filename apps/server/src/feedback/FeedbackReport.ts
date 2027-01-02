import { AgentFeedbackKind, AgentFeedbackTrace } from "@cheche/contracts";
import { resolveCheMcpToolId } from "@cheche/shared/cheMcpToolPresentation";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

// Code points, as the scrubber caps them, so a valid input stays a valid report after redaction.
const FeedbackText = Schema.String.check(Schema.isMaxCodePoints(300));

/** Turns the outline of a requested report covers at least. */
export const FEEDBACK_TRACE_TURNS = 5;

const reportFields = {
  kind: AgentFeedbackKind,
  subject: Schema.String.annotate({ description: "Che tool name, `che` command, or `general`." }),
  expected: FeedbackText,
  actual: FeedbackText,
  workaround: FeedbackText.annotate({ description: "What you did instead, or empty." }),
  // Annotate before the default: an annotation after it never reaches the JSON schema.
  userRequested: Schema.Boolean.annotate({ description: "The user asked for this report." }).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false)),
  ),
};

export const FeedbackInput = Schema.Struct({
  ...reportFields,
  turns: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
    .annotate({
      description: "How many recent turns, counting this one, the problem spans.",
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))),
});

export const FeedbackTrace = AgentFeedbackTrace;
export type FeedbackTrace = AgentFeedbackTrace;

const storedFields = {
  id: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  source: Schema.Literals(["mcp", "cli"]),
  sent: Schema.Boolean,
};

export const FeedbackReport = Schema.Struct({
  ...reportFields,
  ...storedFields,
  trace: Schema.NullOr(FeedbackTrace),
});

/** What `che_feedback` answers: the report, with only the size of what its trace attached. */
export const FeedbackSubmitResult = Schema.Struct({
  ...reportFields,
  ...storedFields,
  trace: Schema.NullOr(FeedbackTrace.mapFields(Struct.omit(["entries"]))),
});

export const FEEDBACK_AWAITING_APPROVAL_NOTE =
  "The user sees this report in a card and chooses there whether to send it and whether to include the conversation. Nothing is sent until they do, and you will not learn their choice. Do not wait for it or send it another way. Call again only if the user asks to change it; that shows a new card.";

/** What `che_feedback` answers for a requested report: shown to the user, not yet sent. */
export const FeedbackAwaitingApproval = Schema.Struct({
  status: Schema.Literal("awaiting_approval"),
  note: Schema.String,
});
export type FeedbackAwaitingApproval = typeof FeedbackAwaitingApproval.Type;

export const FEEDBACK_OFF_MESSAGE =
  "Agent feedback is off. Turn it on in CheCode under Settings > Labs, then try again.";

export class FeedbackOffError extends Schema.TaggedError<FeedbackOffError>()(
  "FeedbackOffError",
  {},
) {
  override get message() {
    return FEEDBACK_OFF_MESSAGE;
  }
}

export type FeedbackSource = "mcp" | "cli";

// Requested reports count when their card is shown, unprompted ones when stored.
export const MAX_REPORTS_PER_TURN = 3;
// Reports from no turn, such as `che feedback`, have no turn to count in.
export const MAX_REPORTS_OUTSIDE_TURNS_PER_HOUR = 10;

// One machine sends a problem (a subject and the failed call it follows) once in this long, so a
// day's reports of a problem count machines. Repeats are kept here and not sent.
export const REPEAT_REPORT_WINDOW_HOURS = 24;

export class FeedbackLimitError extends Schema.TaggedError<FeedbackLimitError>()(
  "FeedbackLimitError",
  { scope: Schema.Literals(["turn", "hour", "cards"]) },
) {
  override get message() {
    switch (this.scope) {
      case "turn":
        return `This turn already sent ${MAX_REPORTS_PER_TURN} agent feedback reports; nothing was sent.`;
      case "cards":
        return `This turn already showed the user ${MAX_REPORTS_PER_TURN} agent feedback reports to approve; nothing was shown.`;
      case "hour":
        return `This machine already sent ${MAX_REPORTS_OUTSIDE_TURNS_PER_HOUR} agent feedback reports outside a turn in the last hour; nothing was sent.`;
    }
  }
}

export class FeedbackNotRequestedError extends Schema.TaggedError<FeedbackNotRequestedError>()(
  "FeedbackNotRequestedError",
  { source: Schema.Literals(["mcp", "cli"]) },
) {
  override get message() {
    return this.source === "cli"
      ? "Agent feedback is set to When I ask: ask your agent in a thread to send it, so you can approve what is sent."
      : "Agent feedback is set to When I ask: send a report only when the user asks for one.";
  }
}

export class FeedbackStorageError extends Schema.TaggedError<FeedbackStorageError>()(
  "FeedbackStorageError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "Could not save agent feedback.";
  }
}

/** The MCP client label `che feedback` signs in with, so its reports count as `cli`. */
export const FEEDBACK_CLI_CLIENT_LABEL = "che feedback cli";

/** Listed `che` command paths a report may name. */
const Che_CLI_COMMANDS: ReadonlyArray<string> = [
  "che",
  "che help",
  "che serve",
  "che app",
  "che pair",
  "che auth",
  "che auth connect-device",
  "che auth connect-device approve",
  "che auth connect-device list",
  "che auth connect-device revoke",
  "che auth pairing",
  "che auth pairing create",
  "che auth pairing list",
  "che auth pairing revoke",
  "che auth session",
  "che auth session issue",
  "che auth session list",
  "che auth session revoke",
  "che environment",
  "che environment name",
  "che environment link",
  "che environment list",
  "che environment unlink",
  "che browser",
  "che browser setup",
  "che project",
  "che project add",
  "che project remove",
  "che project rename",
  "che thread",
  "che thread list",
  "che thread start",
  "che thread send",
  "che thread show",
  "che usage",
  "che usage limits",
  "che usage tokens",
  "che usage cost",
  "che feedback",
  "che feedback list",
  "che workflow",
  "che workflow start",
  "che workflow list",
  "che workflow show",
  "che workflow resume",
  "che workflow cancel",
  "che workflow signal",
  "che workflow withdraw",
  "che workflow questions",
  "che workflow hooks",
  "che workflow store",
  "che workflow store list",
  "che workflow store set",
  "che workflow store delete",
  "che up",
  "che status",
  "che service",
  "che service install",
  "che service restart",
  "che service uninstall",
  "che service status",
  "che service protect",
  "che update",
  "che install",
  "che uninstall",
  "che theme",
  "che theme set",
  "che theme clear",
  "che theme show",
  "che trace",
  "che trace summary",
  "che doctor",
  "che policy",
  "che policy show",
  "che policy check",
  "che policy templates",
  "che policy settings",
  "che triage",
  "che connect",
  "che connect link",
  "che connect login",
  "che connect logout",
  "che connect publish",
  "che connect request",
  "che connect request status",
  "che connect request cancel",
  "che connect status",
  "che connect unlink",
];

export type FeedbackInput = typeof FeedbackInput.Type;
export type FeedbackReport = typeof FeedbackReport.Type;

// The shared resolver knows the presented tools; the prefix covers the rest, such as these.
// Codex also registers `che-code-direct` for Che tools it keeps out of Code Mode.
const Che_PREFIX = /^(?:mcp__che[-_]?code(?:[-_]direct)?__|che[-_]?code(?:[-_]direct)?[.:/])/iu;

/** The bare name of a registered Che tool however a provider prefixed it, else undefined. */
export const resolveCheToolName = (name: string, toolNames: ReadonlyArray<string>) => {
  const tool = resolveCheMcpToolId(name) ?? name.replace(Che_PREFIX, "");
  if (toolNames.includes(tool)) return tool;
  // OpenCode 2 prefixes tools with `che-code-<thread>_`, underscores and all: the longest name wins.
  if (!/^che-code-/iu.test(name)) return undefined;
  return toolNames
    .filter((candidate) => name.endsWith(`_${candidate}`))
    .toSorted((a, b) => b.length - a.length)[0];
};

/**
 * The stored subject: a Che tool, a `che` command, or `general` for anything else. An agent names
 * what it had trouble with, such as a bundled CLI; refusing that loses the report, and storing it
 * would send its free text.
 */
export const resolveFeedbackSubject = (value: string, toolNames: ReadonlyArray<string>) => {
  const subject = value.trim();
  if (Che_CLI_COMMANDS.includes(subject)) return subject;
  return resolveCheToolName(subject, toolNames) ?? "general";
};
