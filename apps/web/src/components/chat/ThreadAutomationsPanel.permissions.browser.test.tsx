import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  ScheduledTaskId,
  ThreadId,
  type AuthSessionState,
  type ScheduledTask,
} from "@cheche/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { act, render as renderUi } from "../../../test/render";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { ThreadAutomationsPanel } from "./ThreadAutomationsPanel";

const environmentId = EnvironmentId.make("remote");
const threadId = ThreadId.make("thread");
const task = {
  id: ScheduledTaskId.make("task"),
  threadId,
  title: "Daily review",
  enabled: true,
  schedule: { type: "interval", everyMs: 60000 },
  lastRunStatus: "never",
} as ScheduledTask;

const sessionState = (allowed: boolean): AuthSessionState => ({
  authenticated: true,
  scopes: allowed ? [AuthOrchestrationOperateScope] : [],
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie"],
    sessionCookieName: "che_session",
  },
});

it.each([true, false])("runs scheduled work only with task permission (%s)", async (allowed) => {
  const sessionAtom = Atom.make<AsyncResult.AsyncResult<AuthSessionState>>(
    AsyncResult.success(sessionState(allowed)),
  );
  const tasksAtom = Atom.make(AsyncResult.success({ tasks: [task], timeZone: "UTC" }));
  using _session = vi.spyOn(environmentSession, "sessionStateAtom").mockReturnValue(sessionAtom);
  using _permission = vi
    .spyOn(serverEnvironment.runScheduledTaskNow, "permissionAtom")
    .mockReturnValue(Atom.make(allowed));
  using _tasks = vi
    .spyOn(serverEnvironment, "scheduledTasksLive")
    .mockReturnValue(tasksAtom as never);
  using _toggle = vi
    .spyOn(serverEnvironment.setScheduledTaskEnabled, "run")
    .mockReturnValue(Effect.void as never);
  using run = vi
    .spyOn(serverEnvironment.runScheduledTaskNow, "run")
    .mockReturnValue(Effect.void as never);

  await using screen = await renderUi(
    <ThreadAutomationsPanel environmentId={environmentId} threadId={threadId} />,
  );
  const button = screen.container.querySelector<HTMLElement>(
    '[aria-label="Run Daily review now"]',
  )!;
  await act(async () => button.click());
  expect(run).toHaveBeenCalledTimes(allowed ? 1 : 0);
});
