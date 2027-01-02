import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { discoverClaudeSkills as discoverSkills } from "./ClaudeSkills.ts";

const discoverClaudeSkills = (
  ...[config, cwd, environment = {}]: Parameters<typeof discoverSkills>
) =>
  discoverSkills(config, cwd, environment).pipe(
    Effect.provideService(HostProcess.Platform, "win32"),
  );

const writeSkill = Effect.fn(function* (
  skillsDir: string,
  directoryName: string,
  contents: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const skillDir = path.join(skillsDir, directoryName);
  yield* fs.makeDirectory(skillDir, { recursive: true });
  yield* fs.writeFileString(path.join(skillDir, "SKILL.md"), contents);
});

it.layer(NodeServices.layer)("discoverClaudeSkills", (it) => {
  it.effect(
    "discovers synced org skills for the active account and respects syncClaudeAiSkills",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const configDir = path.join(
          yield* fs.makeTempDirectoryScoped({ prefix: "che-claude-skills-" }),
          "claude-home",
        );
        const org = "11111111-1111-4111-8111-111111111111";
        const account = "22222222-2222-4222-8222-222222222222";
        const synced = path.join(configDir, "skills", "synced");
        yield* writeSkill(
          path.join(synced, `${org}_${account}`),
          "pdf",
          "---\ndescription: PDFs.\n---\n",
        );
        yield* writeSkill(
          path.join(synced, `33333333-3333-4333-8333-333333333333_${account}`),
          "other-org",
          "# Other org",
        );
        yield* fs.writeFileString(
          path.join(configDir, ".claude.json"),
          JSON.stringify({
            oauthAccount: { organizationUuid: org.toUpperCase(), accountUuid: account },
          }),
        );

        assert.deepEqual(yield* discoverClaudeSkills({ homePath: configDir }), []);
        yield* fs.writeFileString(path.join(synced, `.bucket-${org}_${account}`), "");
        yield* writeSkill(path.join(synced, `${org}_${account}`), "pdf.v2", "# Unsupported name");
        assert.deepEqual(yield* discoverClaudeSkills({ homePath: configDir }), [
          {
            name: "anthropic-skills:pdf",
            path: path.join(synced, `${org}_${account}`, "pdf", "SKILL.md"),
            enabled: true,
            scope: "user",
            description: "PDFs.",
          },
        ]);
        yield* fs.writeFileString(
          path.join(configDir, "settings.json"),
          '{"syncClaudeAiSkills":false}',
        );
        assert.deepEqual(yield* discoverClaudeSkills({ homePath: configDir }), []);

        yield* fs.writeFileString(path.join(configDir, "settings.json"), "{}");
        const tokenAccount = "55555555-5555-4555-8555-555555555555";
        yield* writeSkill(path.join(synced, `${org}_${tokenAccount}`), "token-skill", "# Token");
        yield* fs.writeFileString(path.join(synced, `.bucket-${org}_${tokenAccount}`), "");
        assert.deepEqual(
          (yield* discoverClaudeSkills({ homePath: configDir }, undefined, {
            CLAUDE_CODE_OAUTH_TOKEN: "token",
            CLAUDE_CODE_ACCOUNT_UUID: tokenAccount,
          })).map((skill) => skill.name),
          ["anthropic-skills:token-skill"],
        );
      }),
  );

  it.effect("discovers enabled plugin skills with manifest names and ignores skillOverrides", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const configDir = path.join(
        yield* fs.makeTempDirectoryScoped({ prefix: "che-claude-skills-" }),
        "claude-home",
      );
      const plugin = path.join(configDir, "plugins", "cache", "shop", "plugin", "1.0.0");
      const disabled = path.join(configDir, "plugins", "disabled");
      yield* writeSkill(path.join(disabled, "skills"), "hidden", "# Hidden");
      yield* writeSkill(path.join(plugin, "skills"), "plain", "# Plain");
      yield* writeSkill(
        path.join(plugin, "engineering"),
        "review",
        "---\nname: review-alias\ndescription: Review changes.\ndisable-model-invocation: true\nuser-invocable: false\n---\n",
      );
      yield* fs.makeDirectory(path.join(plugin, ".claude-plugin"), { recursive: true });
      yield* fs.writeFileString(
        path.join(plugin, ".claude-plugin", "plugin.json"),
        '{"name":"manifest-plugin","skills":["./engineering/review"]}',
      );
      yield* fs.writeFileString(
        path.join(configDir, "plugins", "installed_plugins.json"),
        JSON.stringify({
          plugins: {
            "plugin@shop": [{ scope: "user", installPath: plugin }],
            "disabled@shop": [{ scope: "user", installPath: disabled }],
          },
        }),
      );
      yield* fs.writeFileString(
        path.join(configDir, "settings.json"),
        '{"enabledPlugins":{"plugin@shop":true,"disabled@shop":false},"skillOverrides":{"manifest-plugin:plain":"off"}}',
      );
      assert.deepEqual(yield* discoverClaudeSkills({ homePath: configDir }), [
        {
          name: "manifest-plugin:plain",
          path: path.join(plugin, "skills", "plain", "SKILL.md"),
          enabled: true,
          scope: "user",
        },
        {
          name: "manifest-plugin:review-alias",
          path: path.join(plugin, "engineering", "review", "SKILL.md"),
          enabled: true,
          scope: "user",
          description: "Review changes.",
          userInvocationOnly: true,
          userInvocable: false,
        },
      ]);
    }),
  );

  it.effect("merges plugin enablement across user, project, local settings, and worktrees", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "che-claude-skills-" });
      const configDir = path.join(tempDir, "claude-home");
      const workspace = path.join(tempDir, "workspace");
      const userInstall = path.join(configDir, "plugins", "user");
      const projectInstall = path.join(configDir, "plugins", "project");
      const localInstall = path.join(configDir, "plugins", "local");
      const managedInstall = path.join(configDir, "plugins", "managed");
      yield* fs.makeDirectory(path.join(workspace, ".git"), { recursive: true });
      for (const install of [userInstall, projectInstall, localInstall, managedInstall]) {
        yield* writeSkill(path.join(install, "skills"), "review", "# Review");
      }
      yield* fs.writeFileString(
        path.join(configDir, "plugins", "installed_plugins.json"),
        JSON.stringify({
          plugins: {
            "plugin@shop": [
              { scope: "project", projectPath: workspace, installPath: projectInstall },
              { scope: "user", installPath: userInstall },
              { scope: "managed", installPath: managedInstall },
            ],
            "local@shop": [
              { scope: "local", projectPath: workspace, installPath: localInstall },
              { scope: "managed", installPath: managedInstall },
            ],
          },
        }),
      );
      yield* fs.writeFileString(
        path.join(configDir, "settings.json"),
        '{"enabledPlugins":{"plugin@shop":true,"local@shop":false}}',
      );
      yield* fs.makeDirectory(path.join(workspace, ".claude"), { recursive: true });
      yield* fs.writeFileString(
        path.join(workspace, ".claude", "settings.json"),
        '{"enabledPlugins":{"plugin@shop":false,"local@shop":true}}',
      );
      const projectSkills = yield* discoverClaudeSkills({ homePath: configDir }, workspace);
      assert.deepEqual(
        projectSkills.map((s) => [s.name, s.scope, s.path]),
        [["local:review", "project", path.join(localInstall, "skills", "review", "SKILL.md")]],
      );

      yield* fs.writeFileString(
        path.join(workspace, ".claude", "settings.local.json"),
        '{"enabledPlugins":{"plugin@shop":true,"local@shop":false},"skillOverrides":{"invalid":"bogus"}}',
      );
      assert.deepEqual(
        yield* discoverClaudeSkills({ homePath: configDir }, workspace),
        projectSkills,
      );

      yield* fs.writeFileString(
        path.join(workspace, ".claude", "settings.local.json"),
        '{"enabledPlugins":{"plugin@shop":true,"local@shop":true}}',
      );
      const localSkills = yield* discoverClaudeSkills({ homePath: configDir }, workspace);
      assert.deepEqual(
        localSkills.map((s) => [s.name, s.scope, s.path]),
        [
          ["local:review", "project", path.join(localInstall, "skills", "review", "SKILL.md")],
          ["plugin:review", "project", path.join(projectInstall, "skills", "review", "SKILL.md")],
        ],
      );

      yield* fs.writeFileString(
        path.join(configDir, "settings.json"),
        '{"enabledPlugins":{"plugin@shop":true,"local@shop":true}}',
      );
      const worktree = path.join(tempDir, "worktree");
      const worktreeGitDir = path.join(workspace, ".git", "worktrees", "fixture");
      yield* fs.makeDirectory(worktree);
      yield* fs.makeDirectory(worktreeGitDir, { recursive: true });
      yield* fs.writeFileString(path.join(worktree, ".git"), `gitdir: ${worktreeGitDir}\n`);
      yield* fs.writeFileString(path.join(worktreeGitDir, "commondir"), "../..\n");
      yield* fs.writeFileString(path.join(worktreeGitDir, "gitdir"), path.join(worktree, ".git"));
      assert.deepEqual(yield* discoverClaudeSkills({ homePath: configDir }, worktree), localSkills);
    }),
  );

  it.effect("discovers synced plugins and inline --plugin-dir launch args", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "che-claude-skills-" });
      const configDir = path.join(workspace, "config");
      const synced = path.join(configDir, "plugins", "synced");
      const org = "11111111-2222-4333-8444-555555555555";
      const account = "66666666-7777-4888-9999-aaaaaaaaaaaa";
      const bucket = path.join(synced, `${org}_${account}`);
      const pstackDir = path.join(bucket, "pstack");
      const designDir = path.join(bucket, "0f6a7c9e-1111-4222-8333-444444444444~g2");
      yield* writeSkill(path.join(pstackDir, "skills"), "poteto-mode", "# Synced");
      yield* writeSkill(path.join(designDir, "skills"), "design-critique", "# Synced");
      yield* fs.makeDirectory(path.join(designDir, ".claude-plugin"));
      yield* fs.writeFileString(
        path.join(designDir, ".claude-plugin", "plugin.json"),
        '{"name":"design"}',
      );
      yield* fs.writeFileString(
        path.join(bucket, "manifest.json"),
        JSON.stringify({
          plugins: [
            { pluginId: "plugin_01pstack", name: "pstack" },
            {
              pluginId: "plugin_01design",
              name: "0f6a7c9e-1111-4222-8333-444444444444",
              generation: 2,
            },
          ],
        }),
      );
      yield* fs.writeFileString(path.join(synced, `.bucket-${org}_${account}`), "");
      yield* fs.writeFileString(
        path.join(configDir, ".claude.json"),
        JSON.stringify({ oauthAccount: { organizationUuid: org, accountUuid: account } }),
      );
      assert.deepEqual(
        (yield* discoverClaudeSkills({ homePath: configDir }, undefined, {})).map((s) => s.name),
        ["design:design-critique", "pstack:poteto-mode"],
      );
      yield* fs.writeFileString(
        path.join(configDir, "settings.json"),
        '{"syncClaudeAiPlugins":false}',
      );
      assert.deepEqual(yield* discoverClaudeSkills({ homePath: configDir }, undefined, {}), []);

      const named = path.join(workspace, "named");
      yield* fs.makeDirectory(path.join(named, ".claude-plugin"), { recursive: true });
      yield* fs.writeFileString(
        path.join(named, ".claude-plugin", "plugin.json"),
        '{"name":"acme"}',
      );
      yield* writeSkill(path.join(named, "skills"), "qa", "---\ndescription: QA\n---\n");
      yield* writeSkill(path.join(workspace, "local", "skills"), "lint", "# Lint");
      const launchArgs = `--plugin-dir ${named} --plugin-dir=local --model sonnet`;
      assert.deepEqual(
        (yield* discoverClaudeSkills({ homePath: configDir, launchArgs }, workspace)).map(
          (s) => s.name,
        ),
        ["acme:qa", "local:lint"],
      );
      assert.deepEqual(
        (yield* discoverClaudeSkills({ homePath: configDir, launchArgs })).map((s) => s.name),
        ["acme:qa"],
      );
    }),
  );

  it.effect("enforces managed > user > project collision precedence and skillOverrides", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "che-claude-skills-" });
      const configDir = path.join(tempDir, "claude-home");
      const workspace = path.join(tempDir, "workspace");
      const programFiles = path.join(tempDir, "Program Files");
      const programData = path.join(tempDir, "ProgramData");

      yield* writeSkill(path.join(configDir, "skills"), "deploy", "---\ndescription: User\n---");
      yield* writeSkill(
        path.join(workspace, ".agents", "skills"),
        "deploy",
        "---\ndescription: Agents\n---",
      );
      yield* writeSkill(
        path.join(workspace, ".claude", "skills"),
        "deploy",
        "---\ndescription: Project\n---",
      );
      yield* writeSkill(
        path.join(programData, "ClaudeCode", ".claude", "skills"),
        "legacy-only",
        "# Legacy",
      );
      yield* fs.writeFileString(
        path.join(programData, "ClaudeCode", "managed-settings.json"),
        '{"skillOverrides":{"deploy":"off"}}',
      );
      assert.deepEqual(
        yield* discoverClaudeSkills({ homePath: configDir }, workspace, {
          PROGRAMDATA: programData,
        }),
        [
          {
            name: "deploy",
            path: path.join(configDir, "skills", "deploy", "SKILL.md"),
            enabled: false,
            scope: "user",
            description: "User",
          },
        ],
      );

      yield* writeSkill(
        path.join(programFiles, "ClaudeCode", ".claude", "skills"),
        "deploy",
        "---\ndescription: Managed\n---",
      );
      yield* fs.writeFileString(
        path.join(configDir, "settings.json"),
        '{"skillOverrides":{"deploy":"off"}}',
      );
      yield* fs.writeFileString(
        path.join(programFiles, "ClaudeCode", "managed-settings.json"),
        '{"skillOverrides":{"deploy":"on"}}',
      );
      assert.deepEqual(
        yield* discoverClaudeSkills({ homePath: configDir }, workspace, {
          ProgramFiles: programFiles,
          PROGRAMDATA: programData,
        }),
        [
          {
            name: "deploy",
            path: path.join(programFiles, "ClaudeCode", ".claude", "skills", "deploy", "SKILL.md"),
            enabled: true,
            scope: "user",
            description: "Managed",
          },
        ],
      );
    }),
  );

  it.effect(
    "recovers colon-bearing descriptions, honors CLAUDE_CONFIG_DIR, and toggles by directory name",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "che-claude-skills-" });
        const configDir = path.join(tempDir, "claude-home");
        const envDir = path.join(tempDir, "env-config");

        // regression: #9128
        yield* writeSkill(
          path.join(configDir, "skills"),
          "kane-cli",
          '---\nname: frontmatter-alias\ndescription: Read C:\\skills\\guide#tag: continue with "quoted". # trailing: comment\ndisable-model-invocation: yes\nuser-invocable: no\n---',
        );
        yield* fs.makeDirectory(configDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(configDir, "settings.json"),
          '{"skillOverrides":{"kane-cli":"off"}}',
        );
        assert.deepEqual(yield* discoverClaudeSkills({ homePath: configDir }), [
          {
            name: "kane-cli",
            path: path.join(configDir, "skills", "kane-cli", "SKILL.md"),
            enabled: false,
            scope: "user",
            description: 'Read C:\\skills\\guide#tag: continue with "quoted".',
            userInvocationOnly: true,
            userInvocable: false,
          },
        ]);

        yield* writeSkill(path.join(envDir, "skills"), "env-skill", "---\nname: env-skill\n---");
        assert.deepEqual(
          (yield* discoverClaudeSkills({ homePath: "" }, undefined, {
            CLAUDE_CONFIG_DIR: envDir,
          })).map((s) => s.name),
          ["env-skill"],
        );
        assert.deepEqual(
          (yield* discoverClaudeSkills({ homePath: configDir }, undefined, {
            CLAUDE_CONFIG_DIR: envDir,
          })).map((s) => s.name),
          ["kane-cli"],
        );
      }),
  );
});
