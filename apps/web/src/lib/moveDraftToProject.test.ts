import { PrimaryConnectionTarget } from "@cheche/client-runtime/connection";
import { scopeProjectRef } from "@cheche/client-runtime/environment";
import { pastedSecretReference } from "@cheche/client-runtime/secret-request";
import type { EnvironmentProject } from "@cheche/client-runtime/state/shell";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  type ProjectReadFileResult,
} from "@cheche/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { composerTargetKey, DraftId, useComposerDraftStore } from "../composerDraftStore";
import { stagePastedKeys, hasPendingKeys } from "../components/chat/pendingKeys";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "../state/presentation";
import { environmentProjects, projectEnvironment } from "../state/projects";
import { environmentThreadShells } from "../state/threads";
import { readPendingWorkspaceDefault } from "./draftWorkspaceDefaults";
import { moveDraftToProject } from "./moveDraftToProject";

const environmentId = EnvironmentId.make("environment-local");
const draftId = DraftId.make("draft-1");

function makeProject(name: string): EnvironmentProject {
  return {
    id: ProjectId.make(name),
    environmentId,
    title: name,
    workspaceRoot: `/work/${name}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
    scripts: [],
  };
}

const current = makeProject("current");
const added = makeProject("added");
const currentRef = scopeProjectRef(environmentId, current.id);
const addedRef = scopeProjectRef(environmentId, added.id);

beforeEach(() => {
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  useComposerDraftStore.getState().setProjectDraftThreadId(currentRef, draftId);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("moveDraftToProject", () => {
  it("moves a draft the user wrote in, leaving no draft behind in its old project", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(draftId, "Plan the next project");

    expect(moveDraftToProject(draftId, added)).toBe(true);

    expect(store.getDraftSessionByProjectRef(addedRef)?.draftId).toBe(draftId);
    expect(store.getDraftSessionByProjectRef(currentRef)).toBeNull();
    expect(store.getComposerDraft(draftId)?.prompt).toBe("Plan the next project");
  });

  it("moves a draft holding only pasted keys that are not saved yet", () => {
    const store = useComposerDraftStore.getState();
    const owner = composerTargetKey(draftId);
    stagePastedKeys(owner, owner, [{ name: "API_KEY", value: "synthetic", text: "synthetic" }]);
    onTestFinished(() => store.clearComposerContent(draftId));

    expect(moveDraftToProject(draftId, added)).toBe(true);
    expect(store.getDraftSessionByProjectRef(addedRef)?.draftId).toBe(draftId);
    expect(hasPendingKeys(owner)).toBe(true);
    expect(store.getComposerDraft(draftId)?.prompt ?? "").toBe("");
  });

  it("keeps a saved key on its machine while allowing another local project", () => {
    const store = useComposerDraftStore.getState();
    const prompt = pastedSecretReference("API_KEY", `/state/secrets/files/${"a".repeat(32)}`);
    store.setPrompt(draftId, prompt);
    const remote = { ...added, environmentId: EnvironmentId.make("environment-remote") };

    expect(moveDraftToProject(draftId, remote)).toBe(false);
    expect(store.getDraftSessionByProjectRef(currentRef)?.draftId).toBe(draftId);
    expect(moveDraftToProject(draftId, added)).toBe(true);
    expect(store.getComposerDraft(draftId)?.prompt).toBe(prompt);
  });

  it("applies the destination's workspace default, which a send waits for", async () => {
    const query = Atom.make<AsyncResult.AsyncResult<ProjectReadFileResult, never>>(
      AsyncResult.initial(),
    );
    const optimistic = Atom.make<{ data: ProjectReadFileResult } | null>(null);
    vi.spyOn(environmentProjects, "projectAtom").mockReturnValue(Atom.make(added));
    vi.spyOn(environmentPresentations, "presentationsAtom", "get").mockReturnValue(
      Atom.make(
        new Map([
          [
            environmentId,
            {
              entry: {
                target: new PrimaryConnectionTarget({
                  environmentId,
                  label: "Local",
                  httpBaseUrl: "http://127.0.0.1:3773",
                  wsBaseUrl: "ws://127.0.0.1:3773/ws",
                }),
                profile: Option.none(),
                enabled: true,
              },
              connection: { phase: "connected", error: null, traceId: null },
              serverConfig: {
                settings: { ...DEFAULT_SERVER_SETTINGS, defaultThreadEnvMode: null },
                providers: [],
              },
            },
          ],
        ]),
      ) as never,
    );
    vi.spyOn(environmentThreadShells, "threadShellsAtom", "get").mockReturnValue(
      Atom.make([]) as never,
    );
    vi.spyOn(projectEnvironment, "readFile").mockReturnValue(query as never);
    vi.spyOn(projectEnvironment, "optimisticFile").mockReturnValue(optimistic as never);

    const store = useComposerDraftStore.getState();
    store.setPrompt(draftId, "Plan the next project");
    store.setDraftThreadContext(draftId, { envMode: "local" });

    moveDraftToProject(draftId, added);
    const sendWaits = readPendingWorkspaceDefault(draftId);
    expect(sendWaits).not.toBeNull();

    const contents = '{"defaultThreadEnvMode":"worktree"}';
    appAtomRegistry.set(
      query,
      AsyncResult.success({
        relativePath: "che.json",
        contents,
        byteLength: contents.length,
        truncated: false,
      }),
    );
    await sendWaits;
    expect(store.getDraftSession(draftId)?.envMode).toBe("worktree");
  });
});
