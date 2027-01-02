import { assert, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, ProjectId } from "@cheche/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";

import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";

it.effect("queues commands until startup signals readiness", () =>
  Effect.gen(function* () {
    const gate = yield* ServerRuntimeStartup.makeCommandGate;
    const count = yield* Ref.make(0);
    const queued = yield* gate
      .enqueueCommand(Ref.updateAndGet(count, (value) => value + 1))
      .pipe(Effect.forkScoped);

    yield* Effect.yieldNow;
    assert.equal(yield* Ref.get(count), 0);
    yield* gate.signalCommandReady;
    assert.equal(yield* Fiber.join(queued), 1);
  }),
);

it.effect("automatic pull only updates enabled, behind, clean default-branch checkouts", () =>
  Effect.gen(function* () {
    const pulled: string[] = [];
    const workingTreeReads: string[] = [];
    const facts = (cwd: string) => ({
      isRepo: true,
      isDefaultBranch: cwd !== "/feature",
      hasUpstream: true,
      aheadCount: cwd === "/ahead" ? 1 : 0,
      behindCount: cwd === "/current" ? 0 : 1,
    });
    const git = {
      statusDetailsRemote: (cwd: string) =>
        Effect.gen(function* () {
          // Ahead/behind must come from the fetch this pass waits for, not stale refs.
          assert.isTrue(yield* GitVcsDriver.AwaitStatusFetch);
          return facts(cwd) as never;
        }),
      // Working-tree scan is expensive, so only behind checkouts may pay for it.
      statusDetailsLocal: (cwd: string) =>
        Effect.sync(() => {
          workingTreeReads.push(cwd);
          return { ...facts(cwd), hasWorkingTreeChanges: cwd === "/dirty" } as never;
        }),
      pullCurrentBranch: (cwd: string) =>
        Effect.sync(() => {
          pulled.push(cwd);
          return { status: "pulled" as const, refName: "main", upstreamRef: "origin/main" };
        }),
    } as unknown as GitVcsDriver.GitVcsDriver["Service"];
    const project = (workspaceRoot: string) =>
      ({ id: ProjectId.make(workspaceRoot), workspaceRoot }) as never;
    const overrides = (entries: Record<string, boolean>) => ({
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: Object.fromEntries(
        Object.entries(entries).map(([root, defaultAutoPull]) => [
          ProjectId.make(root),
          { defaultAutoPull },
        ]),
      ),
    });

    yield* ServerRuntimeStartup.autoPullProjects(
      [
        project("/clean"),
        project("/current"),
        project("/dirty"),
        project("/ahead"),
        project("/feature"),
        project("/disabled"),
      ],
      overrides({
        "/clean": true,
        "/current": true,
        "/dirty": true,
        "/ahead": true,
        "/feature": true,
        "/disabled": false,
      }),
    ).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, git));

    assert.deepStrictEqual(pulled, ["/clean"]);
    assert.deepStrictEqual(workingTreeReads, ["/clean", "/dirty"]);

    pulled.length = 0;
    yield* ServerRuntimeStartup.autoPullProjects(
      [project("/inherited"), project("/opted-out"), project("/dirty")],
      { ...overrides({ "/opted-out": false }), defaultAutoPull: true },
    ).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, git));
    assert.deepStrictEqual(pulled, ["/inherited"]);
  }),
);
