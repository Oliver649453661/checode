// @effect-diagnostics-next-line nodeBuiltinImport:off -- Hash API keys in memory without retaining raw secrets.
import * as NodeCrypto from "node:crypto";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

export const DEFAULT_CURSOR_API_ENDPOINT = "https://api2.cursor.sh";

const ApiKeyExchange = Schema.Struct({ accessToken: Schema.NonEmptyString });
const decodeJwtPayload = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ exp: Schema.Finite })),
);

const TOKEN_FALLBACK_TTL_MS = 5 * 60_000;
const TOKEN_EXPIRY_SKEW_MS = 60_000;
const MAX_CACHED_TOKENS_PER_CLIENT = 64;

interface CachedAccessToken {
  readonly accessToken: string;
  readonly expiresAtMs: number;
}

// Scoped per HttpClient instance so shared clients reuse tokens without leaking across mock clients in tests.
const tokenCacheByClient = new WeakMap<HttpClient.HttpClient, Map<string, CachedAccessToken>>();

function apiKeyDigest(apiKey: string): string {
  return NodeCrypto.createHash("sha256").update(apiKey).digest("hex");
}

function jwtExpiresAtMs(token: string, nowMs: number): number {
  const parts = token.split(".");
  if (parts.length !== 3) return nowMs + TOKEN_FALLBACK_TTL_MS;
  const payload = decodeJwtPayload(Buffer.from(parts[1]!, "base64url").toString("utf8"));
  return Option.isSome(payload)
    ? payload.value.exp * 1_000 - TOKEN_EXPIRY_SKEW_MS
    : nowMs + TOKEN_FALLBACK_TTL_MS;
}

/** Trades a user API key for the access token Cursor's RPCs accept, as `@cursor/sdk` does. */
export const exchangeCursorApiKey = Effect.fn("exchangeCursorApiKey")(function* (apiKey: string) {
  const client = yield* HttpClient.HttpClient;
  const now = yield* Clock.currentTimeMillis;
  const keyHash = apiKeyDigest(apiKey);
  let clientCache = tokenCacheByClient.get(client);
  const cached = clientCache?.get(keyHash);
  if (cached !== undefined && cached.expiresAtMs > now) {
    return cached.accessToken;
  }
  const response = yield* client.execute(
    HttpClientRequest.post(`${DEFAULT_CURSOR_API_ENDPOINT}/auth/exchange_user_api_key`).pipe(
      HttpClientRequest.bearerToken(apiKey),
      HttpClientRequest.bodyJsonUnsafe({}),
    ),
  );
  const { accessToken } = yield* HttpClientResponse.schemaBodyJson(ApiKeyExchange)(
    yield* HttpClientResponse.filterStatusOk(response),
  );
  const exchangedAt = yield* Clock.currentTimeMillis;
  const expiresAtMs = jwtExpiresAtMs(accessToken, exchangedAt);
  if (expiresAtMs > exchangedAt) {
    if (clientCache === undefined) {
      clientCache = new Map();
      tokenCacheByClient.set(client, clientCache);
    }
    clientCache.delete(keyHash);
    clientCache.set(keyHash, { accessToken, expiresAtMs });
    if (clientCache.size > MAX_CACHED_TOKENS_PER_CLIENT) {
      const oldest = clientCache.keys().next().value;
      if (oldest !== undefined) clientCache.delete(oldest);
    }
  }
  return accessToken;
}, Effect.timeout("10 seconds"));
