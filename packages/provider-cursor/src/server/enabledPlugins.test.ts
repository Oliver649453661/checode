import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { describe } from "vite-plus/test";

import { readCursorEnabledPlugins } from "./enabledPlugins.ts";

const makePluginsClient = (payload: unknown) =>
  HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        Response.json(
          request.url.endsWith("/auth/exchange_user_api_key")
            ? { accessToken: "cursor-access-token" }
            : payload,
        ),
      ),
    ),
  );

describe("readCursorEnabledPlugins", () => {
  it.effect(
    "resolves nameless plugin.marketplace via marketplaces lookup and never matches undefined marketplaceId",
    () =>
      Effect.gen(function* () {
        const client = makePluginsClient({
          marketplaces: [
            { id: 42, name: "cursor-public" },
            { id: "team-id", name: "team-marketplace" },
            { id: "undefined", name: "wrong-undefined-marketplace" },
          ],
          plugins: [
            {
              isEnabled: true,
              plugin: {
                name: "nameless-object-with-marketplaceId",
                marketplaceId: 42,
                marketplace: {},
              },
            },
            {
              isEnabled: true,
              plugin: {
                name: "nameless-object-with-nested-id",
                marketplace: { id: "team-id" },
              },
            },
            {
              isEnabled: true,
              plugin: {
                name: "missing-marketplace-id",
              },
            },
            {
              isEnabled: true,
              plugin: {
                name: "direct-marketplace-name",
                marketplace: { name: "inline-marketplace" },
              },
            },
            {
              isEnabled: true,
              plugin: {
                name: "blocked-plugin",
                marketplace: { name: "cursor-public" },
              },
            },
            {
              isEnabled: false,
              plugin: {
                name: "disabled-plugin",
                marketplace: { name: "cursor-public" },
              },
            },
          ],
          pluginChecks: [{ pluginName: "BLOCKED-PLUGIN" }],
        });

        const plugins = yield* readCursorEnabledPlugins("test-api-key").pipe(
          Effect.provideService(HttpClient.HttpClient, client),
        );

        assert.deepStrictEqual(plugins, [
          { marketplace: "cursor-public", name: "nameless-object-with-marketplaceId" },
          { marketplace: "team-marketplace", name: "nameless-object-with-nested-id" },
          { marketplace: "inline-marketplace", name: "direct-marketplace-name" },
        ]);
      }),
  );
});
