import { RegistryContext } from "@effect/atom-react";
import {
  AuthStandardClientScopes,
  EnvironmentId,
  RuntimeRequestId,
  ThreadId,
  type AuthSessionState,
} from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { environmentSession } from "../../state/session";
import { childThreadApprovalsAtom, threadEnvironment } from "../../state/threads";
import { ChildThreadApprovals } from "./ChildThreadApprovals";

const GRANTED_SESSION = Atom.make(
  AsyncResult.success<AuthSessionState>({
    authenticated: true,
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "che_session",
    },
    scopes: AuthStandardClientScopes,
    sessionMethod: "browser-session-cookie",
    expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
  }),
);

it("shows a failed decision and clears the error when the user retries", async () => {
  const thread = {
    environmentId: EnvironmentId.make("child-env"),
    threadId: ThreadId.make("child"),
  };
  let attempt = 0;
  using _session = vi
    .spyOn(environmentSession, "sessionStateAtom")
    .mockReturnValue(GRANTED_SESSION);
  using _respond = vi.spyOn(threadEnvironment.respondToApproval, "run").mockImplementation(() => {
    attempt += 1;
    return attempt === 1
      ? Effect.fail(new Error("Child environment offline") as never)
      : Effect.succeed(undefined as never);
  });
  const registry = AtomRegistry.make({
    initialValues: [
      [
        childThreadApprovalsAtom(thread),
        [
          {
            thread,
            title: "Compile task",
            approval: {
              requestId: RuntimeRequestId.make("approval"),
              requestKind: "command",
              detail: "Run compiler",
              createdAt: "2026-11-01T00:00:00.000Z",
              responseCapability: "live",
            },
          },
        ],
        { skipInitialRun: true },
      ],
    ],
  });
  using _registry = { [Symbol.dispose]: () => registry.dispose() };

  await using screen = await render(
    <RegistryContext value={registry}>
      <ChildThreadApprovals threadRef={thread} />
    </RegistryContext>,
  );
  await screen.getByRole("button", { name: "Approve", exact: true }).click();
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Child environment offline");
  await screen.getByRole("button", { name: "Approve", exact: true }).click();
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
});
