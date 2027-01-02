import * as HostProcess from "@cheche/shared/HostProcess";
import { resolveNativeModule } from "@cheche/shared/windowsProcessAlive";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import { routineSpan } from "@cheche/shared/observability";

const secretStoreErrorContext = {
  resource: Schema.String,
  cause: Schema.Defect(),
};

export class SecretStoreSecureError extends Schema.TaggedError<SecretStoreSecureError>()(
  "SecretStoreSecureError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to secure ${this.resource}.`;
  }
}

export class SecretStoreNameError extends Schema.TaggedError<SecretStoreNameError>()(
  "SecretStoreNameError",
  {
    resource: Schema.String,
  },
) {
  override get message(): string {
    return `Refused ${this.resource}: a secret name cannot contain a path separator.`;
  }
}

export class SecretStoreReadError extends Schema.TaggedError<SecretStoreReadError>()(
  "SecretStoreReadError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to read ${this.resource}.`;
  }
}

export class SecretStoreTemporaryPathError extends Schema.TaggedError<SecretStoreTemporaryPathError>()(
  "SecretStoreTemporaryPathError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to create temporary path for ${this.resource}.`;
  }
}

export class SecretStorePersistError extends Schema.TaggedError<SecretStorePersistError>()(
  "SecretStorePersistError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to persist ${this.resource}.`;
  }
}

export class SecretStoreRandomGenerationError extends Schema.TaggedError<SecretStoreRandomGenerationError>()(
  "SecretStoreRandomGenerationError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to generate random bytes for ${this.resource}.`;
  }
}

export class SecretStoreConcurrentReadError extends Schema.TaggedError<SecretStoreConcurrentReadError>()(
  "SecretStoreConcurrentReadError",
  {
    resource: Schema.String,
  },
) {
  override get message(): string {
    return `Failed to read ${this.resource} after concurrent creation.`;
  }
}

export class SecretStoreRemoveError extends Schema.TaggedError<SecretStoreRemoveError>()(
  "SecretStoreRemoveError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to remove ${this.resource}.`;
  }
}

export class SecretStoreDecodeError extends Schema.TaggedError<SecretStoreDecodeError>()(
  "SecretStoreDecodeError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to decode ${this.resource}.`;
  }
}

export class SecretStoreEncodeError extends Schema.TaggedError<SecretStoreEncodeError>()(
  "SecretStoreEncodeError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to encode ${this.resource}.`;
  }
}

export const SecretStoreError = Schema.Union([
  SecretStoreSecureError,
  SecretStoreNameError,
  SecretStoreReadError,
  SecretStoreTemporaryPathError,
  SecretStorePersistError,
  SecretStoreRandomGenerationError,
  SecretStoreConcurrentReadError,
  SecretStoreRemoveError,
  SecretStoreDecodeError,
  SecretStoreEncodeError,
]);
export type SecretStoreError = typeof SecretStoreError.Type;
export const isSecretStoreError = Schema.is(SecretStoreError);

const isPlatformError = (value: unknown): value is PlatformError.PlatformError =>
  Predicate.isTagged(value, "PlatformError");

export const isSecretAlreadyExistsError = (error: SecretStoreError): boolean =>
  "cause" in error && isPlatformError(error.cause) && error.cause.reason._tag === "AlreadyExists";

export class ServerSecretStore extends Context.Service<
  ServerSecretStore,
  {
    readonly directory?: string;
    readonly get: (name: string) => Effect.Effect<Option.Option<Uint8Array>, SecretStoreError>;
    readonly set: (name: string, value: Uint8Array) => Effect.Effect<void, SecretStoreError>;
    readonly create: (name: string, value: Uint8Array) => Effect.Effect<void, SecretStoreError>;
    readonly getOrCreateRandom: (
      name: string,
      bytes: number,
    ) => Effect.Effect<Uint8Array, SecretStoreError>;
    readonly remove: (name: string) => Effect.Effect<void, SecretStoreError>;
  }
>()("che/auth/ServerSecretStore") {}

// Read the process token once. No credential bytes or command arguments cross a process boundary.
function windowsProtection() {
  const koffi = resolveNativeModule<typeof import("koffi")>("koffi", {
    moduleUrl: import.meta.url,
  });
  if (!koffi) throw new Error("Windows security APIs unavailable.");
  const api = koffi.load("advapi32.dll");
  const getToken = api.func(
    "int GetTokenInformation(intptr_t, uint32_t, void *, uint32_t, void *)",
  );
  const length = api.func("uint32_t GetLengthSid(void *)");
  const initialize = api.func("int InitializeAcl(void *, uint32_t, uint32_t)");
  const allow = api.func("int AddAccessAllowedAceEx(void *, uint32_t, uint32_t, uint32_t, void *)");
  const set = api.func(
    "uint32_t SetNamedSecurityInfoW(str16, uint32_t, uint32_t, void *, void *, void *, void *)",
  );
  const read = api.func("int GetFileSecurityW(str16, uint32_t, void *, uint32_t, void *)");
  const token = Buffer.alloc(128);
  const needed = Buffer.alloc(4);
  // GetCurrentProcessToken() is the pseudo-handle -4. TokenUser starts with a SID pointer.
  if (!getToken(-4, 1, token, token.length, needed)) throw new Error("Cannot read token owner.");
  const owner = koffi.decode(token, "void *");
  const sid = Buffer.from(koffi.decode(owner, "uint8_t", length(owner)) as Uint8Array);
  const makeAcl = (flags: number) => {
    const acl = Buffer.alloc(16 + sid.length);
    if (!initialize(acl, acl.length, 2) || !allow(acl, 2, flags, 0x1f01ff, sid))
      throw new Error("Cannot construct a private DACL.");
    return acl;
  };
  const directoryAcl = makeAcl(3); // OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE
  const fileAcl = makeAcl(0);
  return (name: string, directory: boolean) => {
    const acl = directory ? directoryAcl : fileAcl;
    // SECURITY_DESCRIPTOR_RELATIVE has 32-bit offsets for Owner and Dacl. Compare the
    // entire ACL, including its size and ACE count, to reject extra or inherited grants.
    const sd = Buffer.alloc(65536 + 128);
    const matches = () => {
      if (!read(name, 5, sd, sd.length, needed)) return false;
      const ownerOffset = sd.readUInt32LE(4);
      const daclOffset = sd.readUInt32LE(16);
      return (
        (sd.readUInt16LE(2) & 0x9004) === 0x9004 &&
        ownerOffset !== 0 &&
        sd.subarray(ownerOffset, ownerOffset + sid.length).equals(sid) &&
        daclOffset !== 0 &&
        sd.subarray(daclOffset, daclOffset + acl.length).equals(acl)
      );
    };
    if (matches()) return;
    // SE_FILE_OBJECT, PROTECTED_DACL_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION
    if (set(name, 1, 0x80000004, null, null, acl, null) !== 0 || !matches())
      throw new Error("Cannot verify the owner-only DACL.");
  };
}

export const privateFiles = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const windows = (yield* HostProcess.Platform) === "win32";
  let protect: ReturnType<typeof windowsProtection> | undefined;
  const secure = (name: string, directory: boolean) =>
    Effect.try({
      try: () => (protect ??= windowsProtection())(name, directory),
      catch: (cause) => new SecretStoreSecureError({ resource: "secret permissions", cause }),
    });
  const directory = Effect.fn("ServerSecretStore.privateDirectory")(function* (name: string) {
    yield* fs.makeDirectory(name, { recursive: true, mode: 0o700 });
    if ((yield* fs.lstat(name)).type !== "Directory")
      return yield* new SecretStoreSecureError({
        resource: "secrets directory",
        cause: "Not a directory.",
      });
    if (windows) yield* secure(name, true);
    else yield* fs.chmod(name, 0o700);
  });
  const write = Effect.fn("ServerSecretStore.writePrivateFile")(function* (
    name: string,
    value: Uint8Array,
  ) {
    const file = yield* fs.open(name, { flag: "wx", mode: 0o600 });
    if (windows) yield* secure(name, false);
    yield* file.writeAll(value);
    yield* file.sync;
  }, Effect.scoped);
  return { directory, write };
});

/** @public */
export const make = Effect.gen(function* () {
  const crypto = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig.ServerConfig;

  const files = yield* privateFiles;
  yield* files
    .directory(serverConfig.secretsDir)
    .pipe(
      Effect.mapError(
        (cause) => new SecretStoreSecureError({ resource: "secrets directory", cause }),
      ),
    );

  // Some names carry text from outside the server; one with a separator would leave the directory.
  const resolveSecretPath = (name: string): Effect.Effect<string, SecretStoreNameError> =>
    /[/\\\0]/.test(name)
      ? Effect.fail(new SecretStoreNameError({ resource: `secret ${JSON.stringify(name)}` }))
      : Effect.succeed(path.join(serverConfig.secretsDir, `${name}.bin`));
  const emptySecretRepair = yield* Semaphore.make(1);
  const isMissingOrNonEmpty = (secret: Option.Option<Uint8Array>) =>
    Option.isNone(secret) || secret.value.byteLength > 0;

  const get: ServerSecretStore["Service"]["get"] = (name) =>
    resolveSecretPath(name).pipe(
      Effect.flatMap((secretPath) =>
        fileSystem.readFile(secretPath).pipe(
          Effect.map((bytes) => Option.some(Uint8Array.from(bytes))),
          Effect.catch((cause) =>
            cause.reason._tag === "NotFound"
              ? Effect.succeedNone
              : Effect.fail(
                  new SecretStoreReadError({
                    resource: `secret ${name}`,
                    cause,
                  }),
                ),
          ),
        ),
      ),
      Effect.withSpan("ServerSecretStore.get", { attributes: routineSpan }),
    );

  // Link publishes a new secret without replacing a concurrent creator. Rename replaces atomically.
  const persist = Effect.fn("ServerSecretStore.persist")(function* (
    name: string,
    value: Uint8Array,
    replace: boolean,
  ) {
    const secretPath = yield* resolveSecretPath(name);
    const uuid = yield* crypto
      .uuidV4()
      .pipe(
        Effect.mapError(
          (cause) => new SecretStoreTemporaryPathError({ resource: `secret ${name}`, cause }),
        ),
      );
    const tempPath = `${secretPath}.${uuid}.tmp`;
    yield* files.write(tempPath, value).pipe(
      Effect.andThen(
        replace ? fileSystem.rename(tempPath, secretPath) : fileSystem.link(tempPath, secretPath),
      ),
      Effect.ensuring(fileSystem.remove(tempPath, { force: true }).pipe(Effect.ignore)),
      Effect.mapError(
        (cause) => new SecretStorePersistError({ resource: `secret ${name}`, cause }),
      ),
    );
  });
  const set: ServerSecretStore["Service"]["set"] = (name, value) => persist(name, value, true);
  const create: ServerSecretStore["Service"]["create"] = (name, value) =>
    persist(name, value, false);

  const getOrCreateRandom: ServerSecretStore["Service"]["getOrCreateRandom"] = (name, bytes) =>
    get(name).pipe(
      // Older builds could persist a 0-byte secret, which is never a usable key. Re-read under
      // the permit, and keep it until an interrupted removal settles, so a caller that saw the
      // empty file cannot remove a key another caller created.
      Effect.filterOrElse(isMissingOrNonEmpty, () =>
        emptySecretRepair.withPermits(1)(
          get(name).pipe(
            Effect.filterOrElse(isMissingOrNonEmpty, () =>
              remove(name).pipe(Effect.as(Option.none<Uint8Array>())),
            ),
            Effect.uninterruptible,
          ),
        ),
      ),
      Effect.flatMap(
        Option.match({
          onSome: Effect.succeed,
          onNone: () =>
            crypto.randomBytes(bytes).pipe(
              Effect.mapError(
                (cause) =>
                  new SecretStoreRandomGenerationError({
                    resource: `secret ${name}`,
                    cause,
                  }),
              ),
              Effect.flatMap((generated) =>
                create(name, generated).pipe(
                  Effect.as(Uint8Array.from(generated)),
                  Effect.catchIf(isSecretStoreError, (error) =>
                    isSecretAlreadyExistsError(error)
                      ? get(name).pipe(
                          Effect.flatMap(
                            Option.match({
                              onSome: Effect.succeed,
                              onNone: () =>
                                Effect.fail(
                                  new SecretStoreConcurrentReadError({
                                    resource: `secret ${name}`,
                                  }),
                                ),
                            }),
                          ),
                        )
                      : Effect.fail(error),
                  ),
                ),
              ),
            ),
        }),
      ),
      Effect.withSpan("ServerSecretStore.getOrCreateRandom"),
    );

  const remove: ServerSecretStore["Service"]["remove"] = (name) =>
    resolveSecretPath(name).pipe(
      Effect.flatMap((secretPath) =>
        fileSystem.remove(secretPath).pipe(
          Effect.catch((cause) =>
            cause.reason._tag === "NotFound"
              ? Effect.void
              : Effect.fail(
                  new SecretStoreRemoveError({
                    resource: `secret ${name}`,
                    cause,
                  }),
                ),
          ),
        ),
      ),
      Effect.withSpan("ServerSecretStore.remove"),
    );

  return ServerSecretStore.of({
    directory: serverConfig.secretsDir,
    get,
    set,
    create,
    getOrCreateRandom,
    remove,
  });
});

export const layer = Layer.effect(ServerSecretStore, make);
