import { scopeThreadRef, scopedThreadKey } from "@cheche/client-runtime/environment";
import type { EnvironmentThreadShell } from "@cheche/client-runtime/state/shell";
import { EnvironmentId } from "@cheche/contracts";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { environmentThreadShells, threadEnvironment } from "../state/threads";
import { makeThreadFixture } from "../test-fixtures";
import { useUiStateStore } from "../uiStateStore";
import { startThreadVisitedMigration } from "./useThreadVisitedMigration";

const localVisit = "2026-10-27T10:00:00.000Z";

function setup(threads: ReadonlyArray<EnvironmentThreadShell>, local = localVisit) {
  const previousVisits = useUiStateStore.getState().threadLastVisitedAtById;
  useUiStateStore.setState({
    threadLastVisitedAtById: Object.fromEntries(
      threads.map((thread) => [
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
        local,
      ]),
    ),
  });
  const visitSpy = vi
    .spyOn(threadEnvironment.visit, "run")
    .mockReturnValue(Effect.succeed({ sequence: 0 }));
  const registry = AtomRegistry.make();
  const originalSubscribe = registry.subscribe.bind(registry);
  let listener: ((next: ReadonlyArray<EnvironmentThreadShell>) => void) | undefined;
  const subscribeSpy = vi
    .spyOn(registry, "subscribe")
    .mockImplementation((atom, callback, options) => {
      if (atom === environmentThreadShells.quietThreadShellsAtom) {
        listener = callback as (next: ReadonlyArray<EnvironmentThreadShell>) => void;
        if (options?.immediate) listener(threads);
        return () => {
          listener = undefined;
        };
      }
      return originalSubscribe(atom, callback, options);
    });
  const stop = startThreadVisitedMigration(registry);
  return {
    visitSpy,
    setThreads(next: ReadonlyArray<EnvironmentThreadShell>) {
      listener?.(next);
    },
    [Symbol.dispose]() {
      stop();
      subscribeSpy.mockRestore();
      visitSpy.mockRestore();
      registry.dispose();
      useUiStateStore.setState({ threadLastVisitedAtById: previousVisits });
    },
  };
}

describe("startThreadVisitedMigration", () => {
  it("preserves mark unread when a client with a newer local visit reloads", () => {
    using migration = setup([makeThreadFixture({ lastVisitedAt: "2026-10-27T09:59:59.999Z" })]);

    expect(migration.visitSpy).not.toHaveBeenCalled();
  });

  it("seeds unset visits once per environment and thread", () => {
    const thread = makeThreadFixture({ lastVisitedAt: null });
    const remote = { ...thread, environmentId: EnvironmentId.make("remote") };
    using migration = setup([thread, remote]);

    expect(migration.visitSpy.mock.calls.map((call) => call[1])).toEqual([
      {
        environmentId: thread.environmentId,
        input: { threadId: thread.id, visitedAt: localVisit },
      },
      {
        environmentId: remote.environmentId,
        input: { threadId: remote.id, visitedAt: localVisit },
      },
    ]);
    migration.setThreads([{ ...thread }, { ...remote }]);
    expect(migration.visitSpy).toHaveBeenCalledTimes(2);
  });
});
