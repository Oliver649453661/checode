import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as CodexError from "../errors.ts";

type CachedDecoder = (input: unknown) => Effect.Effect<unknown, Schema.SchemaError>;
type CachedEncoder = (input: unknown) => Effect.Effect<unknown, Schema.SchemaError>;

const decoderCache = new WeakMap<object, CachedDecoder>();
const encoderCache = new WeakMap<object, CachedEncoder>();

const getDecoder = <A, I>(
  schema: Schema.Codec<A, I>,
): ((input: unknown) => Effect.Effect<A, Schema.SchemaError>) => {
  let cached = decoderCache.get(schema);
  if (cached === undefined) {
    cached = Schema.decodeUnknownEffect(schema) as CachedDecoder;
    decoderCache.set(schema, cached);
  }
  return cached as (input: unknown) => Effect.Effect<A, Schema.SchemaError>;
};

const getEncoder = <A, I>(
  schema: Schema.Codec<A, I>,
): ((input: A) => Effect.Effect<I, Schema.SchemaError>) => {
  let cached = encoderCache.get(schema);
  if (cached === undefined) {
    cached = Schema.encodeEffect(schema) as CachedEncoder;
    encoderCache.set(schema, cached);
  }
  return cached as (input: A) => Effect.Effect<I, Schema.SchemaError>;
};

export const decodeOptionalPayload = <A, I>(
  method: string,
  schema: Schema.Codec<A, I> | undefined,
  raw: unknown,
): Effect.Effect<A, CodexError.CodexAppServerRequestError> => {
  if (!schema) {
    if (raw === undefined) {
      return Effect.sync(() => undefined as A);
    }
    return Effect.fail(
      CodexError.CodexAppServerRequestError.unexpectedPayload(method, "decode-payload", raw),
    );
  }

  return getDecoder(schema)(raw).pipe(
    Effect.mapError((error) =>
      CodexError.CodexAppServerRequestError.invalidPayload(method, "decode-payload", error),
    ),
  );
};

export const encodeOptionalPayload = <A, I>(
  method: string,
  schema: Schema.Codec<A, I> | undefined,
  payload: A,
): Effect.Effect<I | undefined, CodexError.CodexAppServerRequestError> => {
  if (!schema) {
    if (payload === undefined) {
      return Effect.undefined;
    }
    return Effect.fail(
      CodexError.CodexAppServerRequestError.unexpectedPayload(method, "encode-payload", payload),
    );
  }

  return getEncoder(schema)(payload).pipe(
    Effect.mapError((error) =>
      CodexError.CodexAppServerRequestError.invalidPayload(method, "encode-payload", error),
    ),
  );
};

export const decodeNotificationPayload = <A, I>(
  method: string,
  schema: Schema.Codec<A, I> | undefined,
  raw: unknown,
): Effect.Effect<A, CodexError.CodexAppServerProtocolParseError> => {
  if (!schema) {
    if (raw === undefined) {
      return Effect.sync(() => undefined as A);
    }
    return Effect.fail(
      CodexError.CodexAppServerProtocolParseError.fromRequestError(
        "decode-notification-payload",
        method,
        CodexError.CodexAppServerRequestError.unexpectedPayload(method, "decode-payload", raw),
      ),
    );
  }

  return getDecoder(schema)(raw).pipe(
    Effect.mapError((error) =>
      CodexError.CodexAppServerProtocolParseError.fromSchemaError(
        "decode-notification-payload",
        error,
        { method },
      ),
    ),
  );
};

export const runHandler = Effect.fnUntraced(function* <A, B>(
  handler: ((payload: A) => Effect.Effect<B, CodexError.CodexAppServerError>) | undefined,
  payload: A,
  method: string,
) {
  if (!handler) {
    return yield* CodexError.CodexAppServerRequestError.methodNotFound(method);
  }

  return yield* handler(payload).pipe(
    Effect.mapError((error) =>
      CodexError.CodexAppServerRequestError.fromAppServerError(error, method),
    ),
  );
});
