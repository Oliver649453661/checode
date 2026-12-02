// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterAll, assert, it } from "@effect/vitest";
import { ProviderDriverKind } from "@cheche/contracts";
import { OPENCODE_RECIPE, versionDir } from "@cheche/provider-setup";
import * as Effect from "effect/Effect";

import { makeManagedRecipeController } from "./ManagedRecipeInstallation.ts";

const sandbox = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "checode-managed-recipe-test-"));

afterAll(() => {
  NodeFS.rmSync(sandbox, { recursive: true, force: true });
});

it.effect("ignores stale cancel operationIds and blocks removal when binary is protected", () =>
  Effect.gen(function* () {
    const baseDir = NodePath.join(sandbox, "home-1");
    const providersRoot = NodePath.join(baseDir, "providers");
    const vDir = NodePath.join(
      versionDir({ providersRoot }, "opencode", "1.5.0"),
      "package",
      "bin",
    );
    NodeFS.mkdirSync(vDir, { recursive: true });
    const exePath = NodePath.join(vDir, "opencode");
    NodeFS.writeFileSync(exePath, "#!/bin/sh\necho 1.5.0\n", { mode: 0o755 });
    NodeFS.writeFileSync(
      NodePath.join(providersRoot, "setup.json"),
      JSON.stringify({
        opencode: { version: "1.5.0", sha256: "a".repeat(64), installedAt: "2026-01-01T00:00:00Z" },
      }),
    );

    const controller = yield* makeManagedRecipeController(
      ProviderDriverKind.make("opencode"),
      OPENCODE_RECIPE,
      baseDir,
    );
    const initial = yield* controller.state;
    assert.equal(initial.phase, "idle");
    assert.equal(initial.installedVersion, "1.5.0");
    assert.equal(initial.source, "managed");

    // Stale operationId must NOT flip idle state to "cancelled"
    const afterStaleCancel = yield* controller.cancel("stale-operation-id");
    assert.equal(afterStaleCancel.phase, "idle");
    assert.equal((yield* controller.state).phase, "idle");

    // Protected binary path must fail removal and keep binary on disk
    const blocked = yield* controller.remove([exePath]).pipe(Effect.flip);
    assert.include(blocked.detail, "active session is using");
    assert.isTrue(NodeFS.existsSync(exePath));

    // Unprotected removal succeeds and clears managed state
    yield* controller.remove([]);
    assert.isFalse(NodeFS.existsSync(exePath));
    assert.equal((yield* controller.state).installedVersion, null);
  }),
);
