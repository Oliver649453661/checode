import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SecureStore from "expo-secure-store";

export const CONNECTION_CATALOG_KEY = "checode.connection-catalog.v1";
export const DPOP_PROOF_KEY_STORAGE_KEY = "checode.cloud.dpop-proof-key";
export const ANALYTICS_DEVICE_ID_KEY = "checode.analytics.device-id";

const launchReads = new Map<string, Promise<string | null>>();
const readItem = async (key: string) => SecureStore.getItemAsync(key);

// Only native reads overlap loading App. The normal consumer still owns recovery and all writes.
export function startLaunchReads() {
  for (const key of [CONNECTION_CATALOG_KEY, DPOP_PROOF_KEY_STORAGE_KEY, ANALYTICS_DEVICE_ID_KEY]) {
    launchReads.set(
      key,
      readItem(key).catch(() => null),
    );
  }
}

export async function readSecureItem(key: string) {
  const first = launchReads.get(key);
  if (!first) return SecureStore.getItemAsync(key);
  launchReads.delete(key);
  return (await first) ?? SecureStore.getItemAsync(key);
}

const MobileSecureStorageOperation = Schema.Literals(["read", "write", "delete"]);

export class MobileSecureStorageError extends Schema.TaggedError<MobileSecureStorageError>()(
  "MobileSecureStorageError",
  {
    operation: MobileSecureStorageOperation,
    key: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Mobile secure storage operation ${this.operation} failed for key ${this.key}.`;
  }
}

export class MobileSecureStorage extends Context.Service<
  MobileSecureStorage,
  {
    readonly getItem: (key: string) => Effect.Effect<string | null, MobileSecureStorageError>;
    readonly setItem: (key: string, value: string) => Effect.Effect<void, MobileSecureStorageError>;
    readonly removeItem: (key: string) => Effect.Effect<void, MobileSecureStorageError>;
  }
>()("@cheche/mobile/persistence/mobile-secure-storage/MobileSecureStorage") {}

const KEYSTORE_CORRUPTION_PATTERN =
  /BadPaddingException|AEADBadTagException|KeyPermanentlyInvalidatedException|IllegalBlockSizeException|UnrecoverableKeyException|Could not decrypt/i;

export function isKeystoreDecryptionError(cause: unknown): boolean {
  const message = cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause);
  return KEYSTORE_CORRUPTION_PATTERN.test(message);
}

const modify = (key: string, operation: "write" | "delete", run: () => Promise<void>) =>
  Effect.tryPromise({
    try: () => {
      launchReads.delete(key);
      return run();
    },
    catch: (cause) => new MobileSecureStorageError({ operation, key, cause }),
  });
const removeItem = (key: string) => modify(key, "delete", () => SecureStore.deleteItemAsync(key));

const make = MobileSecureStorage.of({
  getItem: Effect.fn("MobileSecureStorage.getItem")((key) =>
    Effect.tryPromise({
      try: () => readSecureItem(key),
      catch: (cause) => new MobileSecureStorageError({ operation: "read", key, cause }),
    }).pipe(
      Effect.catchIf(
        (error) => isKeystoreDecryptionError(error.cause),
        () =>
          Effect.logWarning(`Resetting unreadable Android Keystore entry for key ${key}.`).pipe(
            Effect.andThen(Effect.ignore(removeItem(key))),
            Effect.as(null),
          ),
      ),
    ),
  ),
  setItem: Effect.fn("MobileSecureStorage.setItem")((key, value) =>
    modify(key, "write", () => SecureStore.setItemAsync(key, value)),
  ),
  removeItem: Effect.fn("MobileSecureStorage.removeItem")(removeItem),
});

export const layer = Layer.succeed(MobileSecureStorage, make);
