import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { discoverAntigravitySkills } from "./AntigravitySkills.ts";
import { symlinksSupported } from "@cheche/shared/testing/symlinks";

const writeSkill = Effect.fn("writeSkill")(function* (directory: string, contents: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(directory, { recursive: true });
  const skillPath = path.join(directory, "SKILL.md");
  yield* fileSystem.writeFileString(skillPath, contents);
  return skillPath;
});

const makeWorkspace = Effect.fn("makeWorkspace")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "che-antigravity-skills-" });
  return {
    cwd: path.join(tempDir, "workspace"),
    userHome: path.join(tempDir, "home"),
    profileDirectory: path.join(tempDir, "profile"),
  };
});

it.layer(NodeServices.layer)("discoverAntigravitySkills", (it) => {
  it.effect("reads skills from native user and project roots", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const input = yield* makeWorkspace();
      const roots = [
        { directory: path.join(input.userHome, ".gemini", "config", "skills"), scope: "user" },
        { directory: path.join(input.cwd, ".gemini", "skills"), scope: "project" },
        {
          directory: path.join(input.userHome, ".gemini", "antigravity-cli", "skills"),
          scope: "user",
        },
        { directory: path.join(input.cwd, ".agents", "skills"), scope: "project" },
      ];
      const expected = [];
      for (const [index, root] of roots.entries()) {
        const name = index === 0 ? "2026" : `review-${index}`;
        const description = index === 1 ? "1.0" : `Review ${index}.`;
        const skillPath = yield* writeSkill(
          path.join(root.directory, name),
          `---\nname: ${name}\ndescription: ${description}\n---\n`,
        );
        expected.push({ name, description, path: skillPath, scope: root.scope, enabled: true });
      }
      assert.deepEqual(yield* discoverAntigravitySkills(input), expected);
    }),
  );

  it.effect("reads skills from enabled plugins with .antigravity-plugin manifest precedence", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspace = yield* makeWorkspace();
      const profileDirectory = path.join(
        workspace.userHome,
        "che",
        "providers",
        "antigravity",
        "p",
      );
      const plugins = path.join(profileDirectory, "config", "plugins");
      const skill = (name: string) => `---\nname: ${name}\ndescription: From ${name}.\n---\n`;

      for (const plugin of ["demo", "off", "solo"]) {
        yield* writeSkill(
          path.join(plugins, plugin, "skills", `${plugin}-skill`),
          skill(`${plugin}-skill`),
        );
      }
      yield* fileSystem.makeDirectory(path.join(plugins, "demo", ".antigravity-plugin"));
      yield* fileSystem.writeFileString(
        path.join(plugins, "demo", ".antigravity-plugin", "plugin.json"),
        JSON.stringify({
          name: "demo",
          skills: ["./engineering", "skills/cat/listed", "./files/by-file/SKILL.md"],
        }),
      );
      yield* fileSystem.writeFileString(
        path.join(plugins, "demo", "plugin.json"),
        JSON.stringify({ name: "demo", skills: ["./shadowed"] }),
      );
      for (const [folder, name] of [
        ["engineering/collected", "demo-collected"],
        ["skills/cat/listed", "demo-listed"],
        ["skills/cat/unlisted", "demo-unlisted"],
        ["files/by-file", "demo-by-file"],
        ["shadowed/ignored", "demo-shadowed"],
      ] as const) {
        yield* writeSkill(path.join(plugins, "demo", folder), skill(name));
      }
      yield* fileSystem.writeFileString(path.join(plugins, "off", "plugin.json"), "{}");
      yield* fileSystem.writeFileString(
        path.join(plugins, "solo", "plugin.json"),
        JSON.stringify({ name: "solo", skills: "./only" }),
      );
      yield* writeSkill(path.join(plugins, "solo", "only", "solo-only"), skill("solo-only"));
      yield* fileSystem.writeFileString(
        path.join(profileDirectory, "config", "config.json"),
        JSON.stringify({ plugins: { off: { enabled: false } } }),
      );

      assert.deepEqual(
        (yield* discoverAntigravitySkills({ ...workspace, profileDirectory })).map(
          (s) => s.displayName,
        ),
        [
          "demo:demo-by-file",
          "demo:demo-collected",
          "demo:demo-listed",
          "demo:demo-skill",
          "solo:solo-only",
          "solo:solo-skill",
        ],
      );
    }),
  );

  it.effect.skipIf(!symlinksSupported)("follows directory symlinks for shared skills", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const input = yield* makeWorkspace();
      const sourceDir = path.join(input.userHome, "shared-review");
      yield* writeSkill(sourceDir, "---\nname: review\n---\n");
      const root = path.join(input.cwd, ".agents", "skills");
      const linkedDir = path.join(root, "review");
      yield* fileSystem.makeDirectory(root, { recursive: true });
      yield* fileSystem.symlink(sourceDir, linkedDir);

      const globalRoot = path.join(input.userHome, ".gemini", "config", "skills");
      const globalSkill = yield* writeSkill(
        path.join(globalRoot, "alpha"),
        "---\nname: alpha\n---\n",
      );
      const customRoot = path.join(input.profileDirectory, "custom-skills");
      const customSkill = yield* writeSkill(
        path.join(customRoot, "beta"),
        "---\nname: beta\n---\n",
      );
      const config = path.join(input.profileDirectory, "config");
      const cli = path.join(input.profileDirectory, "antigravity-cli");
      yield* fileSystem.makeDirectory(config);
      yield* fileSystem.makeDirectory(cli);
      yield* fileSystem.symlink(globalRoot, path.join(config, "skills"));
      yield* fileSystem.symlink(path.relative(cli, customRoot), path.join(cli, "skills"));

      assert.deepEqual(yield* discoverAntigravitySkills(input), [
        { name: "alpha", path: globalSkill, scope: "user", enabled: true },
        { name: "beta", path: customSkill, scope: "user", enabled: true },
        { name: "review", path: path.join(linkedDir, "SKILL.md"), scope: "project", enabled: true },
      ]);
    }),
  );

  it.effect("rejects unclosed oversized frontmatter while allowing large bodies", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const input = yield* makeWorkspace();
      const root = path.join(input.cwd, ".agents", "skills");
      const largeBodyPath = yield* writeSkill(
        path.join(root, "large-body"),
        `---\nname: large-body\n---\n${"x".repeat(2_000_000)}`,
      );
      assert.deepEqual(yield* discoverAntigravitySkills(input), [
        { name: "large-body", path: largeBodyPath, scope: "project", enabled: true },
      ]);

      const skillPath = yield* writeSkill(
        path.join(root, "oversized"),
        `---\nname: oversized\ndescription: ${"x".repeat(1_000_000)}\n---\n`,
      );
      const failure = yield* discoverAntigravitySkills(input).pipe(Effect.flip);
      assert.equal(failure.reason, "scan-budget-exhausted");
      assert.equal(failure.path, skillPath);
    }),
  );

  it.effect("applies skills.json filters and inherits and scans referenced global roots once", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const input = yield* makeWorkspace();

      const sharedSkills = path.join(input.userHome, ".agents", "skills");
      const keptPath = yield* writeSkill(
        path.join(sharedSkills, "yagni"),
        "---\nname: yagni\n---\n",
      );
      const experimentalPath = yield* writeSkill(
        path.join(sharedSkills, "experimental-draft"),
        "---\nname: experimental-draft\n---\n",
      );
      const inheritedSkills = path.join(input.userHome, "inherited-skills");
      const inheritedPath = yield* writeSkill(
        path.join(inheritedSkills, "linter"),
        "---\nname: linter\n---\n",
      );
      yield* writeSkill(path.join(inheritedSkills, "skipped"), "---\nname: skipped\n---\n");

      const projectSkills = path.join(input.cwd, "tools", "skills");
      const projectPath = yield* writeSkill(
        path.join(projectSkills, "deploy"),
        "---\nname: deploy\n---\n",
      );
      const releasePath = yield* writeSkill(
        path.join(projectSkills, "public"),
        "---\nname: release\n---\n",
      );
      yield* writeSkill(path.join(projectSkills, "excluded"), "---\nname: excluded-root\n---\n");
      yield* writeSkill(
        path.join(input.userHome, "tilde-skills", "tilde"),
        "---\nname: tilde\n---\n",
      );

      const globalConfigDir = path.join(input.userHome, ".gemini", "config");
      const configSkills = path.join(globalConfigDir, "skills");
      const alphaPath = yield* writeSkill(
        path.join(configSkills, "alpha"),
        "---\nname: alpha\n---\n",
      );
      const inheritedConfigPath = path.join(input.userHome, "shared-skills.json");
      const userSkillsJson = path.join(globalConfigDir, "skills.json");
      yield* fileSystem.makeDirectory(path.join(input.cwd, ".agents"), { recursive: true });
      yield* fileSystem.makeDirectory(path.join(input.profileDirectory, "config"), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(
        inheritedConfigPath,
        JSON.stringify({
          inherits: [{ path: userSkillsJson }],
          entries: [{ path: inheritedSkills }],
        }),
      );
      yield* fileSystem.writeFileString(
        userSkillsJson,
        JSON.stringify({
          inherits: [{ path: inheritedConfigPath, include_only: ["linter"] }],
          entries: [
            { path: sharedSkills, exclude: ["experimental-.*"] },
            { path: "~/tilde-skills" },
          ],
        }),
      );
      yield* fileSystem.writeFileString(
        path.join(input.profileDirectory, "config", "skills.json"),
        JSON.stringify({ inherits: [{ path: userSkillsJson }], entries: [{ path: configSkills }] }),
      );
      yield* fileSystem.writeFileString(
        path.join(input.cwd, ".agents", "skills.json"),
        JSON.stringify({
          entries: [
            { path: "tools/skills/deploy/SKILL.md" },
            { path: "tools/skills/public", include_only: ["public"] },
            { path: "tools/skills/excluded", exclude: ["excluded"] },
          ],
        }),
      );

      const dirReads = new Map<string, number>();
      const countingFs: FileSystem.FileSystem = {
        ...fileSystem,
        readDirectory: (target) => {
          const resolved = path.resolve(target);
          dirReads.set(resolved, (dirReads.get(resolved) ?? 0) + 1);
          return fileSystem.readDirectory(target);
        },
      };
      assert.deepEqual(
        yield* discoverAntigravitySkills(input).pipe(
          Effect.provideService(FileSystem.FileSystem, countingFs),
        ),
        [
          { name: "alpha", path: alphaPath, scope: "user", enabled: true },
          { name: "deploy", path: projectPath, scope: "project", enabled: true },
          { name: "experimental-draft", path: experimentalPath, scope: "user", enabled: true },
          { name: "linter", path: inheritedPath, scope: "user", enabled: true },
          { name: "release", path: releasePath, scope: "project", enabled: true },
          { name: "yagni", path: keptPath, scope: "user", enabled: true },
        ],
      );
      assert.equal(dirReads.get(path.resolve(configSkills)), 1);
    }),
  );
});
