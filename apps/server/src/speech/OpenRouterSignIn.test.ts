import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";
import { expect } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as SecretResolver from "@cheche/secret-provider-core/server/SecretResolver";
import * as ServerSettings from "../serverSettings.ts";

import * as CloudSpeech from "./CloudSpeech.ts";
import * as OpenRouterSignIn from "./OpenRouterSignIn.ts";

it.effect("saves the key OpenRouter returns for a started sign-in, once", () => {
  const exchanges: Array<{ url: string; body: Record<string, string> }> = [];
  const layer = OpenRouterSignIn.layer.pipe(
    Layer.provide(CloudSpeech.layer),
    Layer.provide(SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) })),
    Layer.provide(NodeServices.layer),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => {
            const body =
              request.body._tag === "Uint8Array"
                ? JSON.parse(new TextDecoder().decode(request.body.body))
                : {};
            exchanges.push({ url: request.url, body });
            return HttpClientResponse.fromWeb(
              request,
              Response.json({ key: "sk-or-v1-signed-in" }),
            );
          }),
        ),
      ),
    ),
    Layer.provideMerge(NodeCrypto.layer),
  );
  return Effect.gen(function* () {
    const signIn = yield* OpenRouterSignIn.OpenRouterSignIn;
    const { authorizationUrl, state } = yield* signIn.start({
      callbackUrl: "http://localhost:7243/api/voice/cloud/openrouter/callback",
      label: "CheCode (Laptop)",
    });
    const url = new URL(authorizationUrl);
    expect(url.origin + url.pathname).toBe("https://openrouter.ai/auth");
    expect(url.searchParams.get("callback_url")).toBe(
      "http://localhost:7243/api/voice/cloud/openrouter/callback",
    );
    expect(url.searchParams.get("state")).toBe(state);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(yield* signIn.status(state)).toBe("pending");

    yield* signIn.finish(state, "returned-code");
    expect(yield* signIn.status(state)).toBe("signed-in");
    const [exchange] = exchanges;
    expect(exchange?.url).toBe("https://openrouter.ai/api/v1/auth/keys");
    expect(exchange?.body).toMatchObject({ code: "returned-code", code_challenge_method: "S256" });
    // The verifier sent is the one the challenge was made from.
    const digest = yield* Digest.Digest;
    const challenge = Base64Url.encode(
      yield* digest.digest(Digest.sha256, new TextEncoder().encode(exchange!.body.code_verifier)),
    );
    expect(url.searchParams.get("code_challenge")).toBe(challenge);
    const settings = yield* ServerSettings.ServerSettingsService;
    expect((yield* settings.getSettings).cloudSpeechCredentials.openrouter).toBe(
      "sk-or-v1-signed-in",
    );

    // A state works once, so a replayed callback cannot save another key.
    const replay = yield* signIn.finish(state, "returned-code").pipe(Effect.flip);
    expect(replay.reason).toBe("expired");
    expect(exchanges).toHaveLength(1);
    expect(yield* signIn.status(state)).toBe("signed-in");
  }).pipe(Effect.provide(layer));
});
