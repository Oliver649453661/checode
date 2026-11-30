import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { Che_PROJECT_FILE_NAME, type CheProjectFile } from "@cheche/contracts";
import { CheProjectFileFromJson } from "@cheche/shared/cheProjectFile";

const decodeCheProjectFileJson = Schema.decodeEffect(CheProjectFileFromJson);

export class CheProjectFileLoadError extends Schema.TaggedError<CheProjectFileLoadError>()(
  "CheProjectFileLoadError",
  {
    operation: Schema.Literals(["read", "decode"]),
    workspaceRoot: Schema.String,
    filePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} ${Che_PROJECT_FILE_NAME} at ${this.filePath}.`;
  }
}

export class CheProjectFileLoader extends Context.Service<
  CheProjectFileLoader,
  {
    /** Never fails; missing/unreadable/invalid files return none, with warnings for invalid files. */
    readonly load: (workspaceRoot: string) => Effect.Effect<Option.Option<CheProjectFile>>;
  }
>()("che/project/CheProjectFileLoader") {}

const logCheProjectFileLoadError = (error: CheProjectFileLoadError) =>
  Effect.logWarning(error).pipe(
    Effect.annotateLogs({
      operation: error.operation,
      workspaceRoot: error.workspaceRoot,
      filePath: error.filePath,
      errorTag: error._tag,
    }),
  );

/** @public */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const load: CheProjectFileLoader["Service"]["load"] = Effect.fn("CheProjectFileLoader.load")(
    function* (workspaceRoot) {
      const filePath = path.join(workspaceRoot, Che_PROJECT_FILE_NAME);
      const raw = yield* fileSystem.readFileString(filePath).pipe(
        Effect.asSome,
        Effect.catchTags({
          PlatformError: (error) =>
            error.reason._tag === "NotFound"
              ? Effect.succeed(Option.none<string>())
              : logCheProjectFileLoadError(
                  new CheProjectFileLoadError({
                    operation: "read",
                    workspaceRoot,
                    filePath,
                    cause: error,
                  }),
                ).pipe(Effect.as(Option.none<string>())),
        }),
      );
      if (Option.isNone(raw)) {
        return Option.none<CheProjectFile>();
      }
      return yield* decodeCheProjectFileJson(raw.value).pipe(
        Effect.asSome,
        Effect.catchTags({
          SchemaError: (error) =>
            logCheProjectFileLoadError(
              new CheProjectFileLoadError({
                operation: "decode",
                workspaceRoot,
                filePath,
                cause: error,
              }),
            ).pipe(Effect.as(Option.none<CheProjectFile>())),
        }),
      );
    },
  );

  return CheProjectFileLoader.of({ load });
});

export const layer = Layer.effect(CheProjectFileLoader, make);
