import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import { discoverSshHosts, parseKnownHosts } from "./config.ts";

function makeTempHomeDir() {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* fs.makeTempDirectoryScoped({ prefix: "che-ssh-test-" });
  });
}

describe("ssh config", () => {
  it.effect("discovers ssh config hosts across included files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* makeTempHomeDir();
      const sshDir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(path.join(sshDir, "config.d"), { recursive: true });
      yield* fs.makeDirectory(path.join(sshDir, "teams", "one"), { recursive: true });
      const blockedDir = path.join(sshDir, "teams", "blocked");
      yield* fs.makeDirectory(blockedDir);
      yield* fs.chmod(blockedDir, 0o000);
      yield* Effect.addFinalizer(() => fs.chmod(blockedDir, 0o755).pipe(Effect.ignore));
      yield* fs.writeFileString(
        path.join(sshDir, "config"),
        [
          "Host devbox devbox-admin",
          "  HostName 'devbox.example.com'",
          "Host=equalsbox",
          "Host *",
          "Include=config.d/*.conf",
          "Include teams/*/*.conf",
          "",
        ].join("\n"),
      );
      yield* fs.writeFileString(
        path.join(sshDir, "teams", "one", "hosts.conf"),
        "Host fixture\n  HostName fixture.example.com\n",
      );
      yield* fs.writeFileString(
        path.join(sshDir, "config.d", "team.conf"),
        [
          "Host staging",
          "  HostName staging.example.com",
          "Host *",
          "  ServerAliveInterval 30",
          "",
        ].join("\n"),
      );
      yield* fs.writeFileString(
        path.join(sshDir, "known_hosts"),
        [
          "devbox.example.com ssh-ed25519 AAAA",
          "staging.example.com ssh-ed25519 AAAA",
          "known.example.com ssh-ed25519 AAAA",
          "|1|hashed|entry ssh-ed25519 AAAA",
          "[bastion.example.com]:2222 ssh-ed25519 AAAA",
          "",
        ].join("\n"),
      );

      const hosts = yield* discoverSshHosts({ homeDir });
      assert.deepEqual(hosts, [
        {
          alias: "bastion.example.com",
          hostname: "bastion.example.com",
          username: null,
          port: 2222,
          source: "known-hosts",
        },
        {
          alias: "devbox",
          hostname: "devbox.example.com",
          username: null,
          port: null,
          source: "ssh-config",
        },
        {
          alias: "devbox-admin",
          hostname: "devbox.example.com",
          username: null,
          port: null,
          source: "ssh-config",
        },
        {
          alias: "equalsbox",
          hostname: "equalsbox",
          username: null,
          port: null,
          source: "ssh-config",
        },
        {
          alias: "fixture",
          hostname: "fixture.example.com",
          username: null,
          port: null,
          source: "ssh-config",
        },
        {
          alias: "known.example.com",
          hostname: "known.example.com",
          username: null,
          port: null,
          source: "known-hosts",
        },
        {
          alias: "staging",
          hostname: "staging.example.com",
          username: null,
          port: null,
          source: "ssh-config",
        },
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("parses known_hosts entries without hashed, revoked or unknown-marker hosts", () =>
    Effect.sync(() => {
      assert.deepEqual(
        parseKnownHosts(
          [
            "github.com ssh-ed25519 AAAA",
            "gitlab.com,gitlab-alias ssh-ed25519 BBBB",
            "|1|hashed|entry ssh-ed25519 CCCC",
            "@cert-authority *.example.com ssh-ed25519 DDDD",
            "[ssh.example.com]:2200 ssh-ed25519 EEEE",
            "port.example.com:22 ssh-ed25519 HHHH",
            "::1 ssh-ed25519 FFFF",
            "2001:db8::1 ssh-ed25519 GGGG",
            "@cert-authority ca.example.com ssh-ed25519 IIII",
            "@cert-authority @cert-authority double.example.com ssh-ed25519 JJJJ",
            "@revoked revoked.example.com ssh-ed25519 KKKK",
            "@bogus bogus.example.com ssh-ed25519 MMMM",
            "",
          ].join("\n"),
        ),
        [
          { hostname: "::1", port: null },
          { hostname: "2001:db8::1", port: null },
          { hostname: "ca.example.com", port: null },
          { hostname: "github.com", port: null },
          { hostname: "gitlab-alias", port: null },
          { hostname: "gitlab.com", port: null },
          { hostname: "port.example.com", port: null },
          { hostname: "ssh.example.com", port: 2200 },
        ],
      );
    }),
  );

  it.effect(
    "ignores Include paths through regular files and unreadable non-glob Include directories",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homeDir = yield* makeTempHomeDir();
        const sshDir = path.join(homeDir, ".ssh");
        const regularFile = path.join(sshDir, "not-a-dir");
        const blockedDir = path.join(sshDir, "blocked");
        yield* fs.makeDirectory(blockedDir, { recursive: true });
        yield* fs.writeFileString(regularFile, "plain file\n");
        yield* fs.writeFileString(
          path.join(sshDir, "config"),
          [
            "Host good-before",
            "  HostName before.example.com",
            "Host *",
            "Include not-a-dir/sub.conf",
            "Include not-a-dir/nested/*.conf",
            "Host after-enotdir",
            "  HostName after-enotdir.example.com",
            "Host *",
            "Include blocked/*.conf",
            "Host good-after",
            "  HostName after.example.com",
            "",
          ].join("\n"),
        );

        const enotdirTarget = path.resolve(regularFile, "sub.conf");
        const wrappedFs = FileSystem.make({
          ...fs,
          access: (targetPath, options) =>
            path.resolve(targetPath) === enotdirTarget
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "Unknown",
                    module: "FileSystem",
                    method: "access",
                    cause: Object.assign(new Error("ENOTDIR"), { code: "ENOTDIR" }),
                  }),
                )
              : fs.access(targetPath, options),
          readDirectory: (targetPath, options) =>
            path.resolve(targetPath) === path.resolve(blockedDir)
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "readDirectory",
                    cause: Object.assign(new Error("EACCES"), { code: "EACCES" }),
                  }),
                )
              : fs.readDirectory(targetPath, options),
        });

        const hosts = yield* discoverSshHosts({ homeDir }).pipe(
          Effect.provideService(FileSystem.FileSystem, wrappedFs),
        );
        assert.deepEqual(hosts, [
          {
            alias: "after-enotdir",
            hostname: "after-enotdir.example.com",
            username: null,
            port: null,
            source: "ssh-config",
          },
          {
            alias: "good-after",
            hostname: "good-after",
            username: null,
            port: null,
            source: "ssh-config",
          },
          {
            alias: "good-before",
            hostname: "before.example.com",
            username: null,
            port: null,
            source: "ssh-config",
          },
        ]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
