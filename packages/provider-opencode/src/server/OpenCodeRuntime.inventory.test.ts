import * as NodeAssert from "node:assert/strict";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { createOpencodeClient } from "@opencode-ai/sdk/v2";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import * as OpenCodeServerLedger from "./OpenCodeServerLedger.ts";

const layerTest = OpenCodeRuntime.layer.pipe(
  Layer.provide(OpenCodeServerLedger.layerTest),
  Layer.provideMerge(NodeServices.layer),
);

it.layer(layerTest)("OpenCodeRuntime inventory", (it) => {
  it.effect("discovers directory-scoped commands without retaining prompt templates", () =>
    Effect.gen(function* () {
      const runtime = yield* OpenCodeRuntime.OpenCodeRuntime;
      const requests: Request[] = [];
      const client = createOpencodeClient({
        baseUrl: "http://opencode.test",
        directory: "/workspace/project",
        fetch: Object.assign(
          async (input: string | Request | URL) => {
            const request = input instanceof Request ? input : new Request(input.toString());
            requests.push(request);
            const route = new URL(request.url).pathname;
            return Response.json(
              route === "/provider"
                ? { connected: ["openai"], all: [], default: {} }
                : route === "/command"
                  ? [
                      {
                        name: "review",
                        description: "Review changes",
                        source: "command",
                        hints: ["$ARGUMENTS"],
                        template: "private native template",
                      },
                    ]
                  : [],
            );
          },
          { preconnect: () => undefined },
        ),
      });
      const inventory = yield* runtime.loadOpenCodeInventory(client);
      NodeAssert.deepEqual(inventory.commands, [
        {
          name: "review",
          description: "Review changes",
          source: "command",
          hints: ["$ARGUMENTS"],
        },
      ]);
      const commandRequest = requests.find(
        (request) => new URL(request.url).pathname === "/command",
      );
      NodeAssert.ok(commandRequest);
      NodeAssert.equal(
        new URL(commandRequest.url).searchParams.get("directory") ??
          decodeURIComponent(commandRequest.headers.get("x-opencode-directory") ?? ""),
        "/workspace/project",
      );
    }),
  );

  it.effect(
    "populates the catalog cache for all returned models on the first provider.list fetch",
    () =>
      Effect.gen(function* () {
        let providerListFetches = 0;
        const client = createOpencodeClient({
          baseUrl: "http://opencode.test",
          directory: "/workspace/project",
          fetch: Object.assign(
            async () => {
              providerListFetches += 1;
              return Response.json({
                connected: ["openai", "anthropic"],
                default: {},
                all: [
                  {
                    id: "openai",
                    models: {
                      "gpt-5": {
                        variants: { low: {}, high: {} },
                        limit: { input: 200_000, context: 256_000 },
                      },
                    },
                  },
                  {
                    id: "anthropic",
                    models: {
                      "claude-4": {
                        variants: { max: {} },
                        limit: { context: 1_000_000 },
                      },
                    },
                  },
                ],
              });
            },
            { preconnect: () => undefined },
          ),
        });
        const cache: OpenCodeRuntime.OpenCodeVariantCache = new Map();
        const first = yield* OpenCodeRuntime.readOpenCodeCatalogModel(
          client,
          { providerID: "openai", modelID: "gpt-5" },
          undefined,
          cache,
        );
        const second = yield* OpenCodeRuntime.readOpenCodeCatalogModel(
          client,
          { providerID: "anthropic", modelID: "claude-4" },
          undefined,
          cache,
        );
        NodeAssert.equal(providerListFetches, 1);
        NodeAssert.deepEqual([...(first?.variants ?? [])], ["low", "high"]);
        NodeAssert.equal(first?.contextWindow, 200_000);
        NodeAssert.deepEqual([...(second?.variants ?? [])], ["max"]);
        NodeAssert.equal(second?.contextWindow, 1_000_000);
      }),
  );
});
