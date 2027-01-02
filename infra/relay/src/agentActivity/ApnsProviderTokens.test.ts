// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Crypto has no generateKeyPairSync.
import * as NodeCrypto from "node:crypto";

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as ApnsProviderTokens from "./ApnsProviderTokens.ts";
import { apnsProviderTokenCacheKey } from "./apnsJwt.ts";

const { privateKey } = NodeCrypto.generateKeyPairSync("ec", {
  namedCurve: "prime256v1",
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const signingInput = {
  teamId: "team-1",
  keyId: "key-1",
  privateKey: Redacted.make(privateKey),
};

const WINDOW = ApnsProviderTokens.APNS_JWT_REUSE_SECONDS;

const decodeJwtPayload = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ iat: Schema.Number })),
);

describe("ApnsProviderTokens", () => {
  it.effect("derives the byte-identical token across isolates within a window", () => {
    ApnsProviderTokens.__resetApnsProviderTokenCacheForTest();
    return Effect.gen(function* () {
      const tokens = yield* ApnsProviderTokens.ApnsProviderTokens;
      const first = yield* tokens.getJwt({ ...signingInput, issuedAtUnixSeconds: WINDOW + 10 });

      ApnsProviderTokens.__resetApnsProviderTokenCacheForTest();
      const second = yield* tokens.getJwt({
        ...signingInput,
        issuedAtUnixSeconds: WINDOW * 2 - 1,
      });
      expect(second).toBe(first);

      const payload = yield* decodeJwtPayload(
        Buffer.from(first.split(".")[1]!, "base64url").toString("utf8"),
      );
      expect(payload.iat).toBe(WINDOW);
      ApnsProviderTokens.__resetApnsProviderTokenCacheForTest();
    }).pipe(Effect.provide(ApnsProviderTokens.layer));
  });

  it.effect("rolls to a new token at the window boundary", () => {
    ApnsProviderTokens.__resetApnsProviderTokenCacheForTest();
    return Effect.gen(function* () {
      const tokens = yield* ApnsProviderTokens.ApnsProviderTokens;
      const first = yield* tokens.getJwt({ ...signingInput, issuedAtUnixSeconds: WINDOW + 10 });
      const next = yield* tokens.getJwt({ ...signingInput, issuedAtUnixSeconds: WINDOW * 2 });
      expect(next).not.toBe(first);
      ApnsProviderTokens.__resetApnsProviderTokenCacheForTest();
    }).pipe(Effect.provide(ApnsProviderTokens.layer));
  });

  it("derives stable fingerprints across repeated lookups and equivalent key wrappers", () => {
    const first = apnsProviderTokenCacheKey(signingInput);
    const repeated = apnsProviderTokenCacheKey(signingInput);
    const samePemDifferentWrapper = apnsProviderTokenCacheKey({
      ...signingInput,
      privateKey: Redacted.make(privateKey),
    });
    const differentPem = apnsProviderTokenCacheKey({
      ...signingInput,
      privateKey: Redacted.make(`${privateKey}\n# rotated`),
    });

    expect(repeated).toBe(first);
    expect(samePemDifferentWrapper).toBe(first);
    expect(differentPem).not.toBe(first);
  });

  it.effect("stays deterministic when rotating through more keys than the cache capacity", () => {
    ApnsProviderTokens.__resetApnsProviderTokenCacheForTest();
    return Effect.gen(function* () {
      const tokens = yield* ApnsProviderTokens.ApnsProviderTokens;
      const expectedFirst = yield* tokens.getJwt({
        ...signingInput,
        keyId: "key-0",
        issuedAtUnixSeconds: WINDOW + 10,
      });

      for (let index = 1; index <= 20; index += 1) {
        yield* tokens.getJwt({
          ...signingInput,
          keyId: `key-${index}`,
          issuedAtUnixSeconds: WINDOW + 10,
        });
      }

      const recomputedFirst = yield* tokens.getJwt({
        ...signingInput,
        keyId: "key-0",
        issuedAtUnixSeconds: WINDOW + 10,
      });
      expect(recomputedFirst).toBe(expectedFirst);
      ApnsProviderTokens.__resetApnsProviderTokenCacheForTest();
    }).pipe(Effect.provide(ApnsProviderTokens.layer));
  });
});
