// Scan skills without opening an ACP session and starting its MCP servers.

import type { ServerProviderSkill } from "@cheche/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import { parse as parseYamlDocument } from "yaml";
import * as HostProcess from "@cheche/shared/HostProcess";
import { routineSpan } from "@cheche/shared/routineSpan";

import { CURSOR_PUBLIC_MARKETPLACE, type CursorEnabledPlugin } from "./enabledPlugins.ts";

const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const SKILL_MENTION_PATTERN =
  /(^|\s)\p{Sc}(?![0-9][0-9_]*(?:[kKmMbBtT]|[eE][0-9]+)?(?:\s|$))(?=[a-zA-Z0-9:_-]*[a-zA-Z])([a-zA-Z0-9][a-zA-Z0-9:_-]*)(?=\s|$)/gu;
const HAS_SKILL_MENTION_PATTERN = new RegExp(SKILL_MENTION_PATTERN.source, "u");
const SLASH_SKILL_PATTERN = /(?:^|\s)\/([a-zA-Z0-9][a-zA-Z0-9:_-]*)(?=\s|$)/gu;
const MAX_SKILL_DEPTH = 10;
const MAX_SKILL_BYTES = ByteSize.bytes(1_000_000);
const MAX_SKILL_SCAN_ENTRIES = 10_000;
const MAX_SKILL_SCAN_STATS = 100_000;
const MAX_SKILL_SCAN_BYTES = ByteSize.bytes(8_000_000);

interface CursorSkillFrontmatter {
  readonly description?: string;
  readonly displayName?: string;
  readonly userInvocationOnly?: boolean;
  readonly userInvocable?: boolean;
  readonly cliVisible: boolean;
}

interface CursorSkillScanBudget {
  remainingEntries: number;
  remainingStats: number;
  remainingBytes: bigint;
  exhausted: boolean;
  incomplete: boolean;
}

class CursorSkillsProbeError extends Schema.TaggedError<CursorSkillsProbeError>()(
  "CursorSkillsProbeError",
  {
    reason: Schema.Literals(["scan-budget-exhausted", "filesystem-error"]),
    cwd: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    const location = this.cwd === undefined ? "" : ` for '${this.cwd}'`;
    return `Cursor skill discovery${location} was incomplete (${this.reason}).`;
  }
}

const isSymlinkLoop = ({ reason }: PlatformError.PlatformError) =>
  reason._tag === "BadResource" &&
  typeof reason.cause === "object" &&
  reason.cause !== null &&
  "code" in reason.cause &&
  reason.cause.code === "ELOOP";

const orUndefined = <A, R>(
  effect: Effect.Effect<A, PlatformError.PlatformError, R>,
  budget?: CursorSkillScanBudget,
): Effect.Effect<A | undefined, never, R> =>
  effect.pipe(
    Effect.map((value): A | undefined => value),
    Effect.catchTags({
      PlatformError: (error) => {
        // A symlink loop (ELOOP, mapped to BadResource) resolves nowhere, like a dangling link.
        const unresolved = error.reason._tag === "NotFound" || isSymlinkLoop(error);
        if (!unresolved && budget) budget.incomplete = true;
        return Effect.void.pipe(Effect.as(undefined));
      },
    }),
  );

function parseFrontmatterBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value === 1 ? true : value === 0 ? false : undefined;
  if (typeof value !== "string") return undefined;
  switch (value.trim().toLowerCase()) {
    case "true":
    case "yes":
    case "on":
      return true;
    case "false":
    case "no":
    case "off":
      return false;
    default:
      return undefined;
  }
}

function parseSkillFrontmatter(contents: string): CursorSkillFrontmatter | undefined {
  const match = FRONTMATTER_PATTERN.exec(contents);
  if (!match) return { cliVisible: true };

  let parsed: unknown;
  try {
    parsed = parseYamlDocument(match[1] ?? "");
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;

  const record = parsed as Record<string, unknown>;
  const metadata =
    typeof record.metadata === "object" && record.metadata !== null
      ? (record.metadata as Record<string, unknown>)
      : undefined;
  const rawSurfaces = metadata?.surfaces;
  const surfaces = Array.isArray(rawSurfaces)
    ? rawSurfaces.filter((surface): surface is string => typeof surface === "string")
    : typeof rawSurfaces === "string"
      ? rawSurfaces.split(",")
      : [];
  const description = typeof record.description === "string" ? record.description.trim() : "";
  const displayName = typeof record.name === "string" ? record.name.trim() : "";
  return {
    cliVisible:
      surfaces.length === 0 || surfaces.some((surface) => surface.trim().toLowerCase() === "cli"),
    ...(description ? { description } : {}),
    ...(displayName ? { displayName } : {}),
    ...(parseFrontmatterBoolean(record["disable-model-invocation"]) === true
      ? { userInvocationOnly: true }
      : {}),
    ...(parseFrontmatterBoolean(record["user-invocable"]) === false
      ? { userInvocable: false }
      : {}),
  };
}

interface CursorSkillPlugin {
  readonly name: string;
  readonly directory: string;
  readonly explicitOnly: boolean;
  readonly single: boolean;
}

interface CursorSkillRoot {
  readonly directory: string;
  readonly scope: "user" | "project" | "system";
  readonly plugin?: CursorSkillPlugin;
}

function normalizePathForComparison(value: string, sep: string, isWindows: boolean): string {
  const normalized = isWindows ? value.toLowerCase() : value;
  return normalized.length > 1 && normalized.endsWith(sep) ? normalized.slice(0, -1) : normalized;
}

function sameResolvedPath(left: string, right: string, sep: string, isWindows: boolean): boolean {
  return (
    normalizePathForComparison(left, sep, isWindows) ===
    normalizePathForComparison(right, sep, isWindows)
  );
}

function isWithinDirectory(
  candidate: string,
  base: string,
  sep: string,
  isWindows: boolean,
  allowEqual = false,
): boolean {
  const left = normalizePathForComparison(candidate, sep, isWindows);
  const right = normalizePathForComparison(base, sep, isWindows);
  if (left === right) return allowEqual;
  const prefix = right.endsWith(sep) ? right : `${right}${sep}`;
  return left.startsWith(prefix);
}

const discoverSkillsInRoot = Effect.fn("discoverCursorSkillsInRoot")(function* (input: {
  readonly directory: string;
  readonly rootDirectory: string;
  readonly scope: "user" | "project" | "system";
  readonly plugin?: CursorSkillPlugin;
  readonly budget: CursorSkillScanBudget;
}): Effect.fn.Return<ReadonlyArray<ServerProviderSkill>, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isWindows = (yield* HostProcess.Platform) === "win32";
  const skills: ServerProviderSkill[] = [];
  if (input.budget.exhausted) return skills;
  const { rootDirectory, plugin } = input;
  const visitedDirectories = new Set<string>();

  const visit = Effect.fn("visitCursorSkillDirectory", { attributes: routineSpan })(function* (
    directory: string,
    depth: number,
  ): Effect.fn.Return<void, never> {
    if (input.budget.exhausted) return;
    const resolvedDirectory = yield* orUndefined(fileSystem.realPath(directory), input.budget);
    if (!resolvedDirectory) {
      return;
    }
    const visitKey = normalizePathForComparison(resolvedDirectory, path.sep, isWindows);
    if (visitedDirectories.has(visitKey)) {
      return;
    }
    visitedDirectories.add(visitKey);
    // Outside-root symlinks expose only their own SKILL.md; never traverse the target tree.
    const insideRoot = isWithinDirectory(
      resolvedDirectory,
      rootDirectory,
      path.sep,
      isWindows,
      true,
    );

    if (input.budget.remainingStats === 0) {
      input.budget.exhausted = true;
      return;
    }
    input.budget.remainingStats -= 1;
    const skillPath = path.join(directory, "SKILL.md");
    const pluginRoot =
      plugin !== undefined &&
      sameResolvedPath(resolvedDirectory, plugin.directory, path.sep, isWindows);
    // A manifest pointing at "." lists child skills even when the plugin ships its own SKILL.md.
    const skillInfo =
      pluginRoot && !plugin.single
        ? undefined
        : yield* orUndefined(fileSystem.stat(skillPath), input.budget);
    if (skillInfo?.type === "File") {
      if (plugin) {
        const realSkill = yield* orUndefined(fileSystem.realPath(skillPath));
        if (!realSkill || !isWithinDirectory(realSkill, plugin.directory, path.sep, isWindows)) {
          return;
        }
      }
      let frontmatter: CursorSkillFrontmatter | undefined = plugin
        ? undefined
        : { cliVisible: true };
      if (skillInfo.size <= MAX_SKILL_BYTES && skillInfo.size <= input.budget.remainingBytes) {
        input.budget.remainingBytes -= skillInfo.size;
        const contents = yield* orUndefined(fileSystem.readFileString(skillPath));
        if (contents !== undefined) {
          frontmatter = parseSkillFrontmatter(contents);
        } else {
          input.budget.remainingBytes += skillInfo.size;
        }
      }
      const folder = pluginRoot ? plugin.name : path.basename(directory).trim();
      const name = plugin
        ? (frontmatter?.displayName ?? folder)
            .toLowerCase()
            .replace(/\s+/g, "-")
            .replace(/[^a-z0-9.-]/g, "")
        : folder;
      if (frontmatter?.cliVisible && name) {
        skills.push({
          name,
          path: skillPath,
          scope: input.scope,
          enabled: true,
          ...(frontmatter.displayName && frontmatter.displayName !== name
            ? { displayName: frontmatter.displayName }
            : {}),
          ...(frontmatter.description ? { description: frontmatter.description } : {}),
          ...(frontmatter.userInvocationOnly || plugin?.explicitOnly
            ? { userInvocationOnly: true }
            : {}),
          ...(frontmatter.userInvocable === false ? { userInvocable: false } : {}),
        });
      }
    }

    if (!insideRoot || (plugin && (plugin.single || depth > 0 || skillInfo?.type === "File"))) {
      return;
    }
    const entries = yield* orUndefined(fileSystem.readDirectoryEntries(directory), input.budget);
    if (!entries) {
      return;
    }
    for (const entry of [...entries].sort((left, right) => left.name.localeCompare(right.name))) {
      // Installed dependencies can exhaust the shared budget and hide unrelated skills.
      if (entry.name === "node_modules") continue;
      if (entry.type === "File") continue;
      const child = path.join(directory, entry.name);
      if (entry.type !== "Directory") {
        // Symlinks and unknown entry types need a stat to confirm they target a directory.
        if (input.budget.remainingStats === 0) {
          input.budget.exhausted = true;
          return;
        }
        input.budget.remainingStats -= 1;
        const info = yield* orUndefined(fileSystem.stat(child), input.budget);
        if (info?.type !== "Directory") continue;
      }
      if (depth >= MAX_SKILL_DEPTH) continue;
      if (input.budget.remainingEntries === 0) {
        input.budget.exhausted = true;
        return;
      }
      input.budget.remainingEntries -= 1;
      yield* visit(child, depth + 1);
    }
  });

  yield* visit(rootDirectory, 0);
  return skills;
});

/** Like the Cursor SDK, treats the Git root as the workspace; closest directory first. */
const resolveProjectSkillDirectories = Effect.fn("resolveCursorProjectSkillDirectories")(function* (
  cwd: string,
  userHome: string,
): Effect.fn.Return<ReadonlyArray<string>, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isWindows = (yield* HostProcess.Platform) === "win32";
  const start = yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => path.resolve(cwd)));
  const resolvedUserHome = yield* fileSystem
    .realPath(userHome)
    .pipe(Effect.orElseSucceed(() => path.resolve(userHome)));

  const ancestors: Array<string> = [];
  let current = start;
  while (true) {
    ancestors.push(current);
    const isGitRoot = yield* fileSystem
      .exists(path.join(current, ".git"))
      .pipe(Effect.orElseSucceed(() => false));
    if (isGitRoot) {
      // Keep userHome skills scoped as "user" when $HOME itself is a dotfiles repo.
      return ancestors.filter(
        (directory, index) =>
          index === 0 || !sameResolvedPath(directory, resolvedUserHome, path.sep, isWindows),
      );
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return [start];
    }
    current = parent;
  }
});

const decodeManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      skills: Schema.optional(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
    }),
  ),
);

const pluginSkillPaths = Effect.fn("CursorSkills.pluginSkillPaths")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isWindows = (yield* HostProcess.Platform) === "win32";
  for (const manifest of [
    ".cursor-plugin/plugin.json",
    ".claude-plugin/plugin.json",
    "plugin.json",
  ]) {
    const file = path.join(directory, manifest);
    const info = yield* orUndefined(fs.stat(file));
    if (!info) continue;
    if (info.type !== "File" || info.size > MAX_SKILL_BYTES) return [];
    const resolved = yield* orUndefined(fs.realPath(file));
    if (!resolved || !isWithinDirectory(resolved, directory, path.sep, isWindows)) return [];
    const parsed = decodeManifest(yield* orUndefined(fs.readFileString(file)));
    if (Option.isNone(parsed)) return [];
    const paths = parsed.value.skills;
    if (paths === undefined) break;
    return (typeof paths === "string" ? [paths] : paths).filter(
      (entry) => !entry.includes("..") && !entry.includes("://") && !path.isAbsolute(entry),
    );
  }
  return ["SKILL.md", "skills"];
});

type ReadEnabledPlugins = Effect.Effect<ReadonlyArray<CursorEnabledPlugin>>;

const SKILL_SCAN_CONCURRENCY = 8;

const pluginSkillRoots = Effect.fn("CursorSkills.pluginSkillRoots")(function* (
  home: string,
  readEnabledPlugins?: ReadEnabledPlugins,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isWindows = (yield* HostProcess.Platform) === "win32";
  const base = path.join(home, ".cursor", "plugins");
  const local = yield* orUndefined(fs.realPath(path.join(base, "local")));
  const plugins: Array<{ name: string; directory: string; explicitOnly: boolean }> = [];
  if (local) {
    const entries = yield* orUndefined(fs.readDirectoryEntries(local));
    const localDirs = (entries ?? [])
      .filter(({ name, type }) => !name.startsWith(".") && type !== "File")
      .toSorted((left, right) => left.name.localeCompare(right.name));
    const resolvedLocal = yield* Effect.forEach(
      localDirs,
      ({ name }) =>
        orUndefined(fs.realPath(path.join(local, name))).pipe(
          Effect.map((directory) =>
            directory && isWithinDirectory(directory, local, path.sep, isWindows)
              ? { name, directory, explicitOnly: false }
              : undefined,
          ),
        ),
      { concurrency: SKILL_SCAN_CONCURRENCY },
    );
    for (const plugin of resolvedLocal) {
      if (plugin) plugins.push(plugin);
    }
  }

  const cache = yield* orUndefined(fs.realPath(path.join(base, "cache")));
  if (cache && readEnabledPlugins) {
    const segment = (name: string) => name.replace(/[^a-zA-Z0-9_-]/g, "_");
    const enabled = yield* readEnabledPlugins;
    const resolvedCached = yield* Effect.forEach(
      enabled,
      ({ name, marketplace }) =>
        Effect.gen(function* () {
          const parent = path.join(cache, segment(marketplace), segment(name));
          const versions = yield* orUndefined(fs.readDirectoryEntries(parent));
          // Cursor prunes older revisions after installing. Ignore incomplete downloads during updates.
          const versionDirs = (versions ?? []).filter((version) => version.type === "Directory");
          const markers = yield* Effect.forEach(
            versionDirs,
            (version) => {
              const directory = path.join(parent, version.name);
              return orUndefined(fs.stat(path.join(directory, ".cache-complete"))).pipe(
                Effect.map((marker) =>
                  marker?.type === "File"
                    ? { directory, time: Option.getOrUndefined(marker.mtime)?.getTime() ?? 0 }
                    : undefined,
                ),
              );
            },
            { concurrency: SKILL_SCAN_CONCURRENCY },
          );
          let latest: { directory: string; time: number } | undefined;
          for (const entry of markers) {
            if (entry && (!latest || entry.time > latest.time)) latest = entry;
          }
          if (!latest) return undefined;
          const realDirectory = yield* orUndefined(fs.realPath(latest.directory));
          if (!realDirectory || !isWithinDirectory(realDirectory, cache, path.sep, isWindows)) {
            return undefined;
          }
          // The SDK only loads cursor-public. Other marketplaces need the body on explicit invocation.
          return {
            name,
            directory: realDirectory,
            explicitOnly: marketplace !== CURSOR_PUBLIC_MARKETPLACE,
          };
        }),
      { concurrency: SKILL_SCAN_CONCURRENCY },
    );
    for (const plugin of resolvedCached) {
      if (plugin) plugins.push(plugin);
    }
  }

  const pluginPathsList = yield* Effect.forEach(
    plugins,
    (plugin) => pluginSkillPaths(plugin.directory).pipe(Effect.map((paths) => ({ plugin, paths }))),
    { concurrency: SKILL_SCAN_CONCURRENCY },
  );
  const candidates: Array<{
    readonly plugin: (typeof plugins)[number];
    readonly file: string;
    readonly single: boolean;
  }> = [];
  let remaining = MAX_SKILL_SCAN_ENTRIES;
  for (const { plugin, paths } of pluginPathsList) {
    for (const entry of new Set(paths)) {
      if (remaining === 0) break;
      remaining -= 1;
      const file = path.join(plugin.directory, entry);
      candidates.push({ plugin, file, single: path.basename(file) === "SKILL.md" });
    }
    if (remaining === 0) break;
  }
  const resolvedRoots = yield* Effect.forEach(
    candidates,
    ({ plugin, file, single }) =>
      orUndefined(fs.stat(file)).pipe(
        Effect.map((info) =>
          info?.type === (single ? "File" : "Directory")
            ? {
                directory: single ? path.dirname(file) : file,
                scope: "user" as const,
                plugin: { ...plugin, single },
              }
            : undefined,
        ),
      ),
    { concurrency: SKILL_SCAN_CONCURRENCY },
  );
  return resolvedRoots.filter((root): root is NonNullable<typeof root> => root !== undefined);
});

const inspectCursorSkills = Effect.fn("inspectCursorSkills")(function* (
  cwd?: string,
  environment: NodeJS.ProcessEnv = process.env,
  readEnabledPlugins?: ReadEnabledPlugins,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isWindows = (yield* HostProcess.Platform) === "win32";
  const userHome =
    environment.HOME?.trim() ||
    environment.USERPROFILE?.trim() ||
    (yield* HostProcess.HomeDirectory);
  const rootsBelow = (base: string, scope: "user" | "project") => [
    { directory: path.join(base, ".cursor", "skills"), scope },
    { directory: path.join(base, ".agents", "skills"), scope },
    { directory: path.join(base, ".codex", "skills"), scope },
    { directory: path.join(base, ".claude", "skills"), scope },
  ];
  const projectDirectories = cwd ? yield* resolveProjectSkillDirectories(cwd, userHome) : [];
  const roots: ReadonlyArray<CursorSkillRoot> = [
    ...projectDirectories.flatMap((directory) => rootsBelow(directory, "project")),
    ...rootsBelow(userHome, "user"),
    // Cursor syncs its built-in skills here; same-named user and project skills win.
    { directory: path.join(userHome, ".cursor", "skills-cursor"), scope: "system" as const },
    ...(yield* pluginSkillRoots(userHome, readEnabledPlugins)),
  ];

  const skillsByName = new Map<string, ServerProviderSkill>();
  const budget: CursorSkillScanBudget = {
    remainingEntries: MAX_SKILL_SCAN_ENTRIES,
    remainingStats: MAX_SKILL_SCAN_STATS,
    remainingBytes: MAX_SKILL_SCAN_BYTES,
    exhausted: false,
    incomplete: false,
  };
  // Resolve and deduplicate symlinked roots in precedence order before scanning by tier.
  const resolvedRoots = yield* Effect.forEach(
    roots,
    (root) =>
      orUndefined(fileSystem.realPath(root.directory), budget).pipe(
        Effect.map((rootDirectory) => {
          if (!rootDirectory) return undefined;
          const { plugin } = root;
          if (
            plugin &&
            !isWithinDirectory(rootDirectory, plugin.directory, path.sep, isWindows, true)
          ) {
            return undefined;
          }
          return { ...root, rootDirectory };
        }),
      ),
    { concurrency: SKILL_SCAN_CONCURRENCY },
  );
  const scannedRoots = new Set<string>();
  const uniqueRoots: Array<CursorSkillRoot & { readonly rootDirectory: string }> = [];
  for (const resolved of resolvedRoots) {
    if (!resolved) continue;
    const rawKey = resolved.plugin?.single
      ? path.join(resolved.rootDirectory, "SKILL.md")
      : resolved.rootDirectory;
    const scanKey = normalizePathForComparison(rawKey, path.sep, isWindows);
    if (scannedRoots.has(scanKey)) continue;
    scannedRoots.add(scanKey);
    uniqueRoots.push(resolved);
  }
  // Scan higher-precedence tiers first so large plugin trees cannot exhaust budget before them.
  const tiers = [
    uniqueRoots.filter((root) => root.plugin === undefined && root.scope === "project"),
    uniqueRoots.filter((root) => root.plugin === undefined && root.scope === "user"),
    uniqueRoots.filter((root) => root.plugin === undefined && root.scope === "system"),
    uniqueRoots.filter((root) => root.plugin !== undefined),
  ];
  for (const tier of tiers) {
    if (tier.length === 0 || budget.exhausted) continue;
    const skillsPerRoot = yield* Effect.forEach(
      tier,
      (root) =>
        Effect.suspend(() =>
          budget.exhausted
            ? Effect.succeed<ReadonlyArray<ServerProviderSkill>>([])
            : discoverSkillsInRoot({ ...root, budget }),
        ),
      { concurrency: SKILL_SCAN_CONCURRENCY },
    );
    for (const skills of skillsPerRoot) {
      for (const skill of skills) {
        if (!skillsByName.has(skill.name)) skillsByName.set(skill.name, skill);
      }
    }
  }
  return {
    skills: [...skillsByName.values()].sort((left, right) => left.name.localeCompare(right.name)),
    failureReason: budget.exhausted
      ? ("scan-budget-exhausted" as const)
      : budget.incomplete
        ? ("filesystem-error" as const)
        : undefined,
  };
});

export const discoverCursorSkills = Effect.fn("discoverCursorSkills")(function* (
  cwd?: string,
  environment: NodeJS.ProcessEnv = process.env,
  readEnabledPlugins?: ReadEnabledPlugins,
) {
  return (yield* inspectCursorSkills(cwd, environment, readEnabledPlugins)).skills;
});

export const probeCursorSkills = Effect.fn("probeCursorSkills")(function* (
  cwd?: string,
  environment: NodeJS.ProcessEnv = process.env,
  readEnabledPlugins?: ReadEnabledPlugins,
) {
  const inspection = yield* inspectCursorSkills(cwd, environment, readEnabledPlugins);
  if (inspection.failureReason) {
    return yield* new CursorSkillsProbeError({
      reason: inspection.failureReason,
      ...(cwd ? { cwd } : {}),
    });
  }
  return inspection.skills;
});

/** Cursor invokes Agent Skills with `/name`; Che composers insert `$name`. */
export function hasCursorSkillMention(prompt: string): boolean {
  return HAS_SKILL_MENTION_PATTERN.test(prompt);
}

export function rewriteCursorSkillMentions(
  prompt: string,
  skillNames: ReadonlySet<string>,
): string {
  return prompt.replace(SKILL_MENTION_PATTERN, (match, prefix: string, name: string) =>
    skillNames.has(name) ? `${prefix}/${name}` : match,
  );
}

/** Names invoked as `/name`, the form Cursor uses and `rewriteCursorSkillMentions` produces. */
export function cursorSlashSkillNames(prompt: string): ReadonlySet<string> {
  return new Set(Array.from(prompt.matchAll(SLASH_SKILL_PATTERN), (match) => match[1] ?? ""));
}

/** Carry the body only for skills the SDK omits from the model's catalog. */
export function appendCursorInvokedSkills(
  prompt: string,
  skills: ReadonlyArray<{ readonly name: string; readonly contents: string }>,
): string {
  if (skills.length === 0) return prompt;
  const blocks = skills.map(
    (skill) =>
      `<skill name="${skill.name}">\n${skill.contents.replace(FRONTMATTER_PATTERN, "").trim()}\n</skill>`,
  );
  return `${prompt}\n\nThe user invoked these skills. Follow their instructions:\n\n${blocks.join("\n\n")}`;
}
