// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics processEnvInEffect:off
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ClaudeSettings,
  ProviderDriverKind,
  ProviderInstanceId,
  type CodexSettings,
} from "@cheche/contracts";
import { CLAUDE_RECIPE } from "@cheche/provider-setup";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { makeClaudeAuthController } from "./Drivers/ClaudeAuth.ts";
import { materializeCodexShadowHome, resolveCodexHomeLayout } from "./Drivers/CodexHomeLayout.ts";
import { makeManagedRecipeController } from "./ManagedRecipeInstallation.ts";

const decodeClaudeSettings = Schema.decodeUnknownSync(ClaudeSettings);

describe("ManagedProviderFixes regression suite", () => {
  it.effect("exposes Effect v4 ClaudeAuth binding and terminal auth methods", () =>
    Effect.gen(function* () {
      const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "che-claude-auth-"));
      try {
        const config = decodeClaudeSettings({
          enabled: true,
          binaryPath: "claude",
          homePath: NodePath.join(tmpRoot, "claude-home"),
        });
        const auth = yield* makeClaudeAuthController({
          instanceId: ProviderInstanceId.make("claude-test"),
          config,
          processEnv: {},
          stateDir: tmpRoot,
          refreshSnapshot: Effect.void,
        }).pipe(
          Effect.scoped,
          Effect.provide(
            Layer.mergeAll(
              NodeServices.layer,
              Layer.succeed(HostProcess.HomeDirectory, tmpRoot),
              Layer.succeed(
                SecureRandom.SecureRandom,
                SecureRandom.make((size) => new Uint8Array(size).fill(8)),
              ),
            ),
          ),
        );

        assert.isDefined(auth.credentialBinding);
        assert.equal(auth.credentialBinding.owner, "che");
        assert.include(auth.credentialBinding.key, "claude:home:");
        if (auth.refreshMethods) {
          yield* auth.refreshMethods;
        }
        const authStateOpt = yield* auth.subscribe("session-1").pipe(Stream.runHead);
        const authState = Option.getOrThrow(authStateOpt);
        assert.equal(authState.credentialOwner, "che");
        assert.equal(authState.methods?.length, 1);
        assert.equal(authState.methods?.[0]?.id, "claude-oauth");
        assert.equal(authState.methods?.[0]?.type, "terminal");
      } finally {
        NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
      }
    }),
  );

  it.effect(
    "preserves user-edited Windows shadow config.toml on repeated materializeCodexShadowHome runs",
    () =>
      Effect.gen(function* () {
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "che-codex-win-shadow-"));
        try {
          const sharedHome = NodePath.join(tmpRoot, "shared-codex");
          const shadowHome = NodePath.join(tmpRoot, "shadow-codex");
          NodeFS.mkdirSync(sharedHome, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(sharedHome, "config.toml"),
            'model = "gpt-5"\n',
            "utf8",
          );

          const winEnvLayer = Layer.mergeAll(
            NodeServices.layer,
            Layer.succeed(HostProcess.Platform, "win32"),
            Layer.succeed(HostProcess.HomeDirectory, tmpRoot),
          );

          const codexConfig: CodexSettings = {
            setupMode: "managed",
            enabled: true,
            binaryPath: "codex",
            homePath: sharedHome,
            shadowHomePath: shadowHome,
            launchArgs: "",
            customModels: [],
          };

          const layout = yield* resolveCodexHomeLayout(codexConfig).pipe(
            Effect.provide(winEnvLayer),
          );
          assert.equal(layout.mode, "authOverlay");

          yield* materializeCodexShadowHome(layout).pipe(Effect.provide(winEnvLayer));
          const shadowConfigPath = NodePath.join(shadowHome, "config.toml");
          assert.isTrue(NodeFS.existsSync(shadowConfigPath));

          const edited = `${NodeFS.readFileSync(shadowConfigPath, "utf8")}\n# user-custom-note\n`;
          NodeFS.writeFileSync(shadowConfigPath, edited, "utf8");

          NodeFS.writeFileSync(
            NodePath.join(sharedHome, "config.toml"),
            'model = "gpt-5.4"\napproval_policy = "on-request"\n',
            "utf8",
          );
          yield* materializeCodexShadowHome(layout).pipe(Effect.provide(winEnvLayer));

          const afterSecond = NodeFS.readFileSync(shadowConfigPath, "utf8");
          assert.include(afterSecond, 'model = "gpt-5"');
          assert.include(afterSecond, "# user-custom-note");
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }),
  );

  it.live(
    "detects local CLI first, deploys in-app CLI into <baseDir>/providers, and restores local CLI on remove",
    () =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "che-managed-recipe-"));
        const origPath = process.env.PATH;
        const origMirror = process.env.CHECODE_NPM_REGISTRY;

        const archiveDir = NodePath.join(tmpRoot, "pkg-src", "package");
        NodeFS.mkdirSync(archiveDir, { recursive: true });
        const fakeClaudeBin = NodePath.join(
          archiveDir,
          platform === "win32" ? "claude.exe" : "claude",
        );
        NodeFS.writeFileSync(fakeClaudeBin, "#!/bin/sh\necho '2.1.999 (Claude Code)'\n", {
          mode: 0o755,
        });
        const tarballPath = NodePath.join(tmpRoot, "claude-native.tgz");
        NodeChildProcess.execFileSync("tar", [
          "-czf",
          tarballPath,
          "-C",
          NodePath.join(tmpRoot, "pkg-src"),
          "package",
        ]);
        const tarballBytes = NodeFS.readFileSync(tarballPath);
        const integrity = `sha512-${NodeCrypto.createHash("sha512").update(tarballBytes).digest("base64")}`;

        const server = NodeHttp.createServer((req, res) => {
          const host = req.headers.host ?? "127.0.0.1";
          if (req.url === "/claude-native.tgz") {
            res.writeHead(200, {
              "content-type": "application/octet-stream",
              "content-length": String(tarballBytes.byteLength),
            });
            res.end(tarballBytes);
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              "dist-tags": { latest: "2.1.999" },
              versions: {
                "2.1.999": {
                  version: "2.1.999",
                  dist: {
                    tarball: `http://${host}/claude-native.tgz`,
                    integrity,
                    unpackedSize: tarballBytes.byteLength,
                  },
                },
              },
            }),
          );
        });

        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              server.listen(0, "127.0.0.1", () => resolve());
            }),
        );

        try {
          const addr = server.address();
          const port = typeof addr === "object" && addr ? addr.port : 0;
          process.env.CHECODE_NPM_REGISTRY = `http://127.0.0.1:${port}`;

          const localBinDir = NodePath.join(tmpRoot, "local-bin");
          NodeFS.mkdirSync(localBinDir, { recursive: true });
          const localClaude = NodePath.join(
            localBinDir,
            platform === "win32" ? "claude.exe" : "claude",
          );
          NodeFS.writeFileSync(localClaude, "#!/bin/sh\necho '2.1.100 (Claude Code)'\n", {
            mode: 0o755,
          });
          process.env.PATH = `${localBinDir}${NodePath.delimiter}${origPath ?? ""}`;

          const baseDir = NodePath.join(tmpRoot, "checode-data");
          const userDataMarker = NodePath.join(baseDir, "userdata", "keep.txt");
          NodeFS.mkdirSync(NodePath.dirname(userDataMarker), { recursive: true });
          NodeFS.writeFileSync(userDataMarker, "preserve-user-data", "utf8");

          const controller = yield* makeManagedRecipeController(
            ProviderDriverKind.make("claudeAgent"),
            CLAUDE_RECIPE,
            baseDir,
          );

          const initial = yield* controller.state;
          assert.equal(initial.source, "local");
          assert.isNull(initial.installedVersion);
          assert.equal(initial.executablePath, localClaude);
          assert.isFalse(initial.canRemove);

          const settledFiber = yield* controller.changes.pipe(
            Stream.filter((s) => s.phase === "succeeded" || s.phase === "failed"),
            Stream.runHead,
            Effect.forkChild,
          );
          yield* controller.start;
          const settledOpt = yield* Fiber.join(settledFiber);
          const finalState = Option.getOrThrow(settledOpt);

          assert.equal(finalState.phase, "succeeded", finalState.message ?? undefined);
          assert.equal(finalState.source, "managed");
          assert.equal(finalState.installedVersion, "2.1.999");
          assert.isTrue(finalState.canRemove);
          assert.isTrue(
            (finalState.executablePath ?? "").startsWith(NodePath.join(baseDir, "providers")),
          );
          assert.isTrue(
            NodeFS.existsSync(
              NodePath.join(
                baseDir,
                "providers",
                "shims",
                platform === "win32" ? "claude.cmd" : "claude",
              ),
            ),
          );

          yield* controller.remove();
          const afterRemove = yield* controller.state;
          assert.equal(afterRemove.source, "local");
          assert.isNull(afterRemove.installedVersion);
          assert.equal(afterRemove.executablePath, localClaude);
          assert.equal(NodeFS.readFileSync(userDataMarker, "utf8"), "preserve-user-data");
        } finally {
          process.env.PATH = origPath;
          if (origMirror === undefined) delete process.env.CHECODE_NPM_REGISTRY;
          else process.env.CHECODE_NPM_REGISTRY = origMirror;
          server.close();
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }),
  );
});
