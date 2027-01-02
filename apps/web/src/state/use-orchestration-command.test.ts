import type { AtomCommand } from "@cheche/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  EnvironmentAuthorizationError,
  EnvironmentId,
} from "@cheche/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { afterEach, assert, beforeEach, expect, it, vi } from "vite-plus/test";

import * as session from "./session";
import * as useAtomCommandModule from "./use-atom-command";
import { useOrchestrationCommand } from "./use-orchestration-command";

const first = EnvironmentId.make("primary");
const second = EnvironmentId.make("secondary");
type Target = { environmentId: EnvironmentId; input: { threadId: string } };
const run = vi.fn();
const command: AtomCommand<Target, string, Error> = { label: "thread mutation", run };
const target = (environmentId: EnvironmentId): Target => ({
  environmentId,
  input: { threadId: "thread-1" },
});
const allowed = new Set<string>();

beforeEach(() => {
  allowed.clear();
  run.mockReset().mockResolvedValue(AsyncResult.success("receipt"));
  vi.spyOn(useAtomCommandModule, "useAtomCommand").mockReturnValue(run);
  vi.spyOn(session, "readEnvironmentScope").mockImplementation(
    (environmentId, scope) => scope === AuthOrchestrationOperateScope && allowed.has(environmentId),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

it("checks the command's environment instead of borrowing the primary grant", async () => {
  allowed.add(first);
  const mutate = useOrchestrationCommand(command, { reportFailure: false });
  const result = await mutate(target(second));
  assert(result._tag === "Failure");
  const error = Cause.squash(result.cause);
  expect(error).toBeInstanceOf(EnvironmentAuthorizationError);
  expect(error).toMatchObject({ requiredScope: AuthOrchestrationOperateScope });
  expect(run).not.toHaveBeenCalled();

  expect(await mutate(target(first))).toMatchObject({ _tag: "Success", value: "receipt" });
  expect(run).toHaveBeenCalledWith(target(first));
});
