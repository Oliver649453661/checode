import {
  AuthFilesystemReadScope,
  AuthTerminalOperateScope,
  EnvironmentId,
  ProjectId,
  type ManagedPolicySummary,
  type ServerConfig,
  type WorktreeLayoutCommand,
} from "@cheche/contracts";
import * as Effect from "effect/Effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "./rpc/atomRegistry";
import { filesystemEnvironment } from "./state/filesystem";
import { environmentPresentations } from "./state/presentation";
import * as session from "./state/session";
import {
  ensureWorktreeLayoutApproved,
  readWorktreeLayoutApprovalState,
  respondToWorktreeLayoutApproval,
  subscribeWorktreeLayoutApprovalHost,
} from "./worktreeLayoutApproval";

const environmentId = EnvironmentId.make("environment:layout");
const projectId = ProjectId.make("project:layout");

let scopes = new Set<string>();
let commands: WorktreeLayoutCommand[] | null = [];
let policy: ManagedPolicySummary | undefined;
let approved: unknown[] = [];

const create: WorktreeLayoutCommand = {
  kind: "create",
  command: "./scripts/new-workspace.sh",
  approved: false,
};
const remove: WorktreeLayoutCommand = {
  kind: "remove",
  command: "./scripts/remove-workspace.sh",
  approved: false,
};
const ensure = () =>
  ensureWorktreeLayoutApproved({ environmentId, projectId, projectTitle: "Shop" });
const untilAsked = () =>
  vi.waitFor(() => expect(readWorktreeLayoutApprovalState().open).toBe(true));
/** Answers the request on screen, as the dialog's buttons do. */
const respond = (approved: boolean) =>
  respondToWorktreeLayoutApproval(readWorktreeLayoutApprovalState().request!.id, approved);

const mountHost = () => ({ [Symbol.dispose]: subscribeWorktreeLayoutApprovalHost(() => {}) });

describe("worktree layout approval before a worktree thread starts", () => {
  beforeEach(() => {
    scopes = new Set([AuthFilesystemReadScope, AuthTerminalOperateScope]);
    commands = [create, remove];
    policy = undefined;
    approved = [];
    vi.spyOn(session, "readEnvironmentScope").mockImplementation((_, scope) => scopes.has(scope));
    const originalGet = appAtomRegistry.get.bind(appAtomRegistry);
    vi.spyOn(appAtomRegistry, "get").mockImplementation((atom) =>
      atom === environmentPresentations.serverConfigsAtom
        ? (new Map([[environmentId, { managedPolicy: policy } as ServerConfig]]) as ReturnType<
            typeof originalGet
          >)
        : originalGet(atom),
    );
    vi.spyOn(filesystemEnvironment.readLayoutCommands, "run").mockImplementation(() =>
      commands === null
        ? Effect.fail(new Error("unavailable") as never)
        : Effect.succeed({ commands }),
    );
    vi.spyOn(filesystemEnvironment.approveLayoutCommands, "run").mockImplementation((_, value) => {
      approved.push(value.input);
      return Effect.succeed({ commands: [] });
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shows both unapproved commands and records the texts shown once the user approves", async () => {
    using _host = mountHost();
    const outcome = ensure();
    await untilAsked();
    expect(readWorktreeLayoutApprovalState().request).toMatchObject({
      projectTitle: "Shop",
      commands: [create, remove],
    });
    expect(approved).toEqual([]);

    respond(true);
    await expect(outcome).resolves.toEqual({ status: "proceed" });
    expect(approved).toEqual([
      {
        projectId,
        approvals: [
          { kind: "create", command: create.command },
          { kind: "remove", command: remove.command },
        ],
      },
    ]);
  });

  it("asks only about the command whose text is not approved", async () => {
    commands = [{ ...create, approved: true }, remove];
    using _host = mountHost();
    const outcome = ensure();
    await untilAsked();
    expect(readWorktreeLayoutApprovalState().request?.commands).toEqual([remove]);
    respond(true);
    await outcome;
    expect(approved).toEqual([
      { projectId, approvals: [{ kind: "remove", command: remove.command }] },
    ]);
  });

  it("records nothing and stops the send when the user cancels", async () => {
    using _host = mountHost();
    const outcome = ensure();
    await untilAsked();
    respond(false);
    await expect(outcome).resolves.toEqual({ status: "cancelled" });
    expect(approved).toEqual([]);
  });

  it("drops an answer to a request that another one replaced", async () => {
    using _host = mountHost();
    const first = ensure();
    await untilAsked();
    const shown = readWorktreeLayoutApprovalState().request!;
    // The file changes and a second send asks while the first is still on screen.
    commands = [{ ...create, command: "./scripts/other.sh" }];
    const second = ensure();
    await expect(first).resolves.toEqual({ status: "cancelled" });
    await vi.waitFor(() => expect(readWorktreeLayoutApprovalState().request).not.toBe(shown));

    respondToWorktreeLayoutApproval(shown.id, true);
    expect(readWorktreeLayoutApprovalState().open).toBe(true);
    expect(approved).toEqual([]);

    respond(false);
    await expect(second).resolves.toEqual({ status: "cancelled" });
    expect(approved).toEqual([]);
  });

  it("does not ask when every command is approved, or the project declares none", async () => {
    commands = [{ ...create, approved: true }];
    await expect(ensure()).resolves.toEqual({ status: "proceed" });
    commands = [];
    await expect(ensure()).resolves.toEqual({ status: "proceed" });
    expect(readWorktreeLayoutApprovalState().open).toBe(false);
  });

  it("stops with a reason on a connection that cannot approve", async () => {
    scopes = new Set([AuthFilesystemReadScope]);
    const outcome = await ensure();
    expect(outcome.status).toBe("blocked");
    expect(approved).toEqual([]);
  });

  it("leaves the answer to the server when the commands cannot be read or policy turns them off", async () => {
    commands = null;
    await expect(ensure()).resolves.toEqual({ status: "proceed" });
    commands = [create];
    policy = {
      organization: "Example Corp",
      lockedSettings: [],
      limits: { worktreeLayoutCommands: false },
    };
    await expect(ensure()).resolves.toEqual({ status: "proceed" });
    scopes = new Set([AuthTerminalOperateScope]);
    policy = undefined;
    await expect(ensure()).resolves.toEqual({ status: "proceed" });
    expect(approved).toEqual([]);
  });
});
