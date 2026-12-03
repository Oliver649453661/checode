import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { auditRepository } from "./audit-independence.ts";

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layer))("audit-independence", (it) => {
  it.effect("passes across the live CheCode repository", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const root = yield* path.fromFileUrl(new URL("..", import.meta.url));
      assert.deepEqual(yield* auditRepository(root), []);
    }),
  );

  it.effect(
    "flags case-insensitive Tier-1/Tier-2 tokens, unallowlisted deps files, and Tier-3 SHA-256 tampering",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fixture = yield* fs.makeTempDirectoryScoped({ prefix: "checode-audit-test-" });
        const write = Effect.fnUntraced(function* (relPath: string, content: string) {
          const full = path.join(fixture, relPath);
          yield* fs.makeDirectory(path.dirname(full), { recursive: true });
          yield* fs.writeFileString(full, content);
        });
        yield* write("LICENSE", "MIT License\nCopyright (c) 2026 cheche\n");
        yield* write("assets/prod/che-black-windows.ico", "tampered-icon");
        yield* write(
          ".task-cache.json",
          '{"remote":"https://che-task-cache.pinglabs.workers.dev"}',
        );
        yield* write(
          "apps/web/src/leak.ts",
          'export const envName = "t3code_api_token"; export const saas = "chechat";\n',
        );
        yield* write("docs/user/brand.md", "Forked from pingdotgg / t3 code!\n");
        yield* write("apps/web/deps/rogue-package-1.0.0.tgz", "rogue");
        yield* write("apps/mobile/deps/sneaky.ts", 'export const hidden = "t3code";\n');

        const tracked = [
          "LICENSE",
          "assets/prod/che-black-windows.ico",
          ".task-cache.json",
          "apps/web/src/leak.ts",
          "docs/user/brand.md",
          "apps/web/deps/rogue-package-1.0.0.tgz",
          "apps/mobile/deps/sneaky.ts",
        ];
        const findings = yield* auditRepository(fixture, tracked);
        const tiers = new Set(findings.map((item) => item.tier));

        assert.isTrue(tiers.has("tier1-path"));
        assert.isTrue(tiers.has("tier1-token"));
        assert.isTrue(tiers.has("tier2-brand"));
        assert.isTrue(tiers.has("tier3-integrity"));
        assert.isTrue(
          findings.some((item) => item.file === "apps/web/deps/rogue-package-1.0.0.tgz"),
        );
        assert.isTrue(
          findings.some(
            (item) => item.file === "apps/mobile/deps/sneaky.ts" && item.tier === "tier2-brand",
          ),
        );
      }),
  );
});
