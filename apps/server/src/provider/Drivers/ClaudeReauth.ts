// @effect-diagnostics-next-line nodeBuiltinImport:off -- Compare the installed file without journaling a second copy of the token.
import * as NodeCrypto from "node:crypto";
import { type ProviderInstanceId, ProviderSetupError } from "@cheche/contracts";
import { writeFileStringAtomically } from "@cheche/shared/atomicWrite";
import { resolveSymlinkTarget } from "@cheche/shared/symlink";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { acquireServiceSelectionLock } from "../../cloud/serviceSelectionLock.ts";

const decodeObject = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encodeObject = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const isRecord = Schema.is(Schema.Record(Schema.String, Schema.Unknown));

function field(object: Readonly<Record<string, unknown>>, key: string) {
  const value = object[key];
  return typeof value === "string" ? value.trim().toLowerCase() || undefined : undefined;
}

export const CLAUDE_FOLDER_MISMATCH =
  "This Claude folder is signed in to a different account. Restore the saved account or use a separate provider instance.";

export function claudeAccountJournal(
  path: Path.Path,
  directory: string,
  instanceId: ProviderInstanceId,
) {
  const journalPath = path.join(directory, ".che-claude-reauth.json");
  const withLock = <A, E, R>(operation: "start" | "logout", task: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.tryPromise({
        try: () => acquireServiceSelectionLock(journalPath),
        catch: () =>
          new ProviderSetupError({
            instanceId,
            operation,
            detail: "Could not lock the Claude account folder. Try again.",
          }),
      }),
      () => task,
      (release) => Effect.sync(release),
    );
  return { journalPath, withLock };
}

/** A new file-backed login stays private to the CLI until its account and status are verified. */
export const stageClaudeReauth = Effect.fnUntraced(function* (input: {
  readonly instanceId: ProviderInstanceId;
  readonly directory: string;
  readonly expectedEmail?: string | undefined;
  readonly fileBacked?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const failure = (detail: string) =>
    new ProviderSetupError({ instanceId: input.instanceId, operation: "start", detail });
  const unreadable = () =>
    failure("Could not verify the saved Claude login. No account was replaced.");
  const read = Effect.fnUntraced(function* (file: string) {
    if ((yield* fs.lstat(file)).type !== "File") return yield* unreadable();
    const raw = yield* fs.readFileString(file);
    const object = decodeObject(raw.replace(/^\uFEFF/u, ""));
    if (Option.isNone(object)) return yield* unreadable();
    return { raw, value: object.value };
  });
  const credentialsPath = path.join(input.directory, ".credentials.json");
  const statePath = path.join(input.directory, ".claude.json");
  const { journalPath, withLock } = claudeAccountJournal(path, input.directory, input.instanceId);
  const readOptional = (file: string) =>
    read(file).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined));
  const write = <E = never, R = never>(
    filePath: string,
    contents: string,
    beforeRename?: Effect.Effect<void, E, R>,
  ) => writeFileStringAtomically({ filePath, contents, beforeRename });
  const changed = () => failure("The Claude login changed during sign-in. Refresh and try again.");
  // The vendor CLI can change either file without taking CheCode's lock.
  const installedState = Effect.fnUntraced(function* (digest: string) {
    const state = (yield* readOptional(statePath))?.value;
    const installed = yield* readOptional(credentialsPath);
    if (!installed || NodeCrypto.hash("sha256", installed.raw) !== digest) return;
    return state;
  });
  const saveAccount = Effect.fnUntraced(function* (
    digest: string,
    previous: unknown,
    next: unknown,
  ) {
    const value = yield* installedState(digest);
    if (!value) return false;
    if (Equal.equals(value.oauthAccount, next)) return true;
    if (!Equal.equals(value.oauthAccount, previous)) return yield* changed();
    yield* write(
      statePath,
      yield* encodeObject({ ...value, oauthAccount: next }),
      Effect.gen(function* () {
        const latestState = (yield* readOptional(statePath))?.value;
        if (!latestState || !Equal.equals(latestState.oauthAccount, previous)) {
          return yield* changed();
        }
        const latestCredentials = yield* readOptional(credentialsPath);
        if (!latestCredentials || NodeCrypto.hash("sha256", latestCredentials.raw) !== digest) {
          return yield* changed();
        }
      }),
    );
    return true;
  });
  // Finish an interrupted pair of renames only while our credential file is still installed.
  const recover = Effect.gen(function* () {
    const journal = yield* readOptional(journalPath);
    if (!journal) return;
    const { digest, previous, next } = journal.value;
    if (!isRecord(previous) || !isRecord(next) || typeof digest !== "string")
      return yield* unreadable();
    yield* saveAccount(digest, previous, next);
    yield* fs.remove(journalPath);
  });
  const withAccountLock = <A, E, R>(task: Effect.Effect<A, E, R>) =>
    withLock("start", recover.pipe(Effect.andThen(task), Effect.uninterruptible));
  const expected = input.expectedEmail?.trim().toLowerCase();
  const saved = yield* withAccountLock(
    Effect.gen(function* () {
      const credentials = yield* readOptional(credentialsPath);
      const account = (yield* readOptional(statePath))?.value.oauthAccount;
      if (!expected && account == null && credentials?.value.claudeAiOauth == null) return;
      if (input.fileBacked === false) {
        return yield* failure(
          "Sign out of this Claude account before changing a secure-storage login.",
        );
      }
      if (!credentials || !isRecord(credentials.value.claudeAiOauth) || !isRecord(account)) {
        return yield* unreadable();
      }
      return { credentials, account };
    }),
  );
  if (!saved) return;
  const { credentials, account } = saved;
  const email = field(account, "emailAddress");
  const uuid = field(account, "accountUuid");
  const organization = field(account, "organizationUuid");
  if (!email && !uuid) return yield* unreadable();
  if (email && expected && expected !== email) {
    return yield* failure(CLAUDE_FOLDER_MISMATCH);
  }

  const directory = yield* fs.makeTempDirectoryScoped({
    directory: path.dirname(input.directory),
    prefix: ".che-claude-reauth-",
  });
  const settings = path.join(input.directory, "settings.json");
  if (
    (yield* fs.exists(settings)) &&
    (yield* resolveSymlinkTarget(settings)) === path.resolve(settings)
  ) {
    yield* fs.copyFile(settings, path.join(directory, "settings.json"));
  }

  const commit = Effect.fnUntraced(function* (statusEmail: string | undefined) {
    const fresh = yield* read(path.join(directory, ".claude.json"));
    const next = fresh.value.oauthAccount;
    const replacement = (yield* read(path.join(directory, ".credentials.json"))).value
      .claudeAiOauth;
    if (
      !isRecord(next) ||
      !isRecord(replacement) ||
      typeof replacement.accessToken !== "string" ||
      !replacement.accessToken.trim()
    ) {
      return yield* unreadable();
    }
    const newEmail = field(next, "emailAddress");
    if (
      (uuid && field(next, "accountUuid") !== uuid) ||
      (organization && field(next, "organizationUuid") !== organization) ||
      (email && newEmail !== email) ||
      (expected && newEmail !== expected) ||
      (statusEmail && newEmail !== statusEmail.trim().toLowerCase())
    ) {
      return yield* failure(CLAUDE_FOLDER_MISMATCH);
    }
    yield* withAccountLock(
      Effect.gen(function* () {
        const current = yield* readOptional(credentialsPath);
        if (
          !current ||
          !Equal.equals(current.value.claudeAiOauth, credentials.value.claudeAiOauth) ||
          !Equal.equals((yield* readOptional(statePath))?.value.oauthAccount, account)
        )
          return yield* changed();
        const newCredentials = yield* encodeObject({
          ...current.value,
          claudeAiOauth: replacement,
        });
        const digest = NodeCrypto.hash("sha256", newCredentials);
        yield* write(journalPath, yield* encodeObject({ digest, previous: account, next }));
        const wroteCredentials = yield* Effect.result(
          write(
            credentialsPath,
            newCredentials,
            Effect.gen(function* () {
              if (!Equal.equals((yield* readOptional(statePath))?.value.oauthAccount, account)) {
                return yield* changed();
              }
              const latest = yield* readOptional(credentialsPath);
              if (!latest || latest.raw !== current.raw) {
                return yield* changed();
              }
            }),
          ),
        );
        if (wroteCredentials._tag === "Failure") {
          if (!(yield* installedState(digest))) {
            yield* fs.remove(journalPath).pipe(Effect.ignore);
          }
          return yield* wroteCredentials.failure;
        }
        const update = yield* Effect.result(saveAccount(digest, account, next));
        if (
          update._tag === "Failure" &&
          Equal.equals((yield* installedState(digest))?.oauthAccount, account)
        ) {
          yield* write(
            credentialsPath,
            current.raw,
            Effect.gen(function* () {
              if (!Equal.equals((yield* readOptional(statePath))?.value.oauthAccount, account)) {
                return yield* changed();
              }
              const latest = yield* readOptional(credentialsPath);
              if (!latest || NodeCrypto.hash("sha256", latest.raw) !== digest) {
                return yield* changed();
              }
            }),
          ).pipe(
            Effect.catchTags({ ProviderSetupError: () => Effect.void }),
            Effect.mapError(() =>
              failure(
                "Claude could not restore its previous login. Check the account folder before retrying.",
              ),
            ),
          );
        }
        yield* fs.remove(journalPath);
        if (update._tag === "Failure") return yield* update.failure;
        if (!update.success) return yield* changed();
      }),
    );
  });
  return { directory, commit };
});
