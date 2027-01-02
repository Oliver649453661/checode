import type { EnvironmentProject } from "@cheche/client-runtime/state/shell";
import { PrimaryConnectionTarget } from "@cheche/client-runtime/connection";
import { scopeProjectRef } from "@cheche/client-runtime/environment";
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type HostResourcesSnapshot,
  type ProjectReadFileResult,
  type ServerProvider,
  type VcsListRefsInput,
  type VcsRef,
} from "@cheche/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@cheche/contracts/settings";
import { createModelSelection } from "@cheche/shared/model";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import type { EnvironmentPresentation } from "../../state/environments";
import { environmentPresentations } from "../../state/presentation";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { environmentProjects, projectEnvironment } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { vcsEnvironment } from "../../state/vcs";
import { useDraftEnvironmentRouting } from "./useDraftEnvironmentRouting";

const FIXED_NOW = Date.parse("2026-11-10T01:00:00.000Z");

const resourcesFor = (cpuCount: number, cpuUtilization: number): HostResourcesSnapshot => ({
  sampledAt: FIXED_NOW,
  cpuCount,
  cpuUtilization,
  totalMemoryBytes: 16 * 1024 * 1024 * 1024,
  availableMemoryBytes: 12 * 1024 * 1024 * 1024,
});

function projectFileResult(contents: string) {
  return AsyncResult.success<ProjectReadFileResult>({
    relativePath: "che.json",
    byteLength: new TextEncoder().encode(contents).byteLength,
    contents,
    truncated: false,
  });
}

function setup() {
  const stack = new DisposableStack();
  stack.use(vi.spyOn(Date, "now").mockReturnValue(FIXED_NOW));
  const a = EnvironmentId.make("machine-a");
  const b = EnvironmentId.make("machine-b");
  const draftId = DraftId.make("fresh-routing-draft");
  const projectId = ProjectId.make("project");
  const projectsAtom = Atom.make<ReadonlyArray<EnvironmentProject>>([]).pipe(Atom.keepAlive);
  let refs: VcsRef[] = [];
  const state = {
    pickedEnvironmentId: b as EnvironmentId | null,
    get projects() {
      return appAtomRegistry.get(projectsAtom);
    },
    set projects(next: ReadonlyArray<EnvironmentProject>) {
      appAtomRegistry.set(projectsAtom, next);
    },
    get refs() {
      return refs;
    },
    set refs(next: VcsRef[]) {
      refs = next;
    },
  };
  const projectFileAtom = Atom.make<AsyncResult.AsyncResult<ProjectReadFileResult, never>>(
    projectFileResult("{}"),
  ).pipe(Atom.keepAlive);
  const hostResourcesSpy = vi
    .spyOn(serverEnvironment, "hostResources")
    .mockImplementation(
      ({ environmentId }) =>
        Atom.make(
          AsyncResult.success(
            environmentId === state.pickedEnvironmentId
              ? resourcesFor(8, 0.1)
              : resourcesFor(2, 0.8),
          ),
        ) as never,
    );
  const listRefs = vi
    .spyOn(vcsEnvironment, "listRefs")
    .mockReturnValue(Atom.make(AsyncResult.initial()) as never);
  const readFile = vi
    .spyOn(projectEnvironment, "readFile")
    .mockReturnValue(projectFileAtom as never);
  stack.use(hostResourcesSpy);
  stack.use(
    vi.spyOn(serverEnvironment, "configValueAtom").mockReturnValue(Atom.make(null) as never),
  );
  stack.use(
    vi
      .spyOn(environmentPresentations, "presentationsAtom", "get")
      .mockReturnValue(Atom.make(new Map()) as never),
  );
  stack.use(vi.spyOn(primaryEnvironmentIdAtom, "read").mockReturnValue(a));
  stack.use(
    vi.spyOn(environmentProjects, "projectsAtom", "get").mockReturnValue(projectsAtom as never),
  );
  stack.use(
    vi
      .spyOn(environmentProjects, "projectAtom")
      .mockImplementation(
        (ref) =>
          Atom.make(
            (get) =>
              get(projectsAtom).find(
                (project) =>
                  project.environmentId === ref.environmentId && project.id === ref.projectId,
              ) ?? null,
          ) as never,
      ),
  );
  stack.use(listRefs);
  stack.use(
    vi.spyOn(vcsEnvironment.readRefs, "run").mockImplementation(
      (
        _registry,
        { environmentId, input }: { environmentId: EnvironmentId; input: VcsListRefsInput },
      ) =>
        Effect.sync(() => {
          const matched =
            environmentId === "machine-b"
              ? refs.filter((ref) => {
                  if (
                    !input.includeMatchingRemoteRefs &&
                    ref.isRemote &&
                    refs.some((local) => !local.isRemote && ref.name === `origin/${local.name}`)
                  )
                    return false;
                  return !input.query || ref.name.includes(input.query);
                })
              : [];
          return {
            refs: matched,
            isRepo: true,
            hasPrimaryRemote: false,
            nextCursor: null,
            totalCount: matched.length,
          };
        }) as never,
    ),
  );
  stack.use(readFile);
  stack.defer(() => useComposerDraftStore.getState().clearDraftThread(draftId));

  const store = useComposerDraftStore.getState();
  store.clearDraftThread(draftId);
  store.setProjectDraftThreadId(scopeProjectRef(a, projectId), draftId, {
    environmentSelection: "auto",
    loadBalancedEnvironmentId: a,
  });
  store.setPrompt(draftId, "Keep this prompt");
  const provider: ServerProvider = {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    availability: "available",
    version: null,
    checkedAt: "2026-11-10T01:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  };
  const input: Parameters<typeof useDraftEnvironmentRouting>[0] = {
    draftId,
    draftThread: store.getDraftSession(draftId),
    envLocked: false,
    automaticEnvironment: true,
    logicalProjectEnvironments: [a, b].map((environmentId) => ({
      environmentId,
      projectId,
      label: environmentId,
      isPrimary: environmentId === a,
      machine: "desktop",
    })),
    environmentById: new Map(
      [a, b].map((id): [EnvironmentId, EnvironmentPresentation] => [
        id,
        {
          environmentId: id,
          label: id,
          displayUrl: null,
          relayManaged: false,
          pinned: false,
          entry: {
            target: new PrimaryConnectionTarget({
              environmentId: id,
              label: id,
              httpBaseUrl: "http://localhost:3000",
              wsBaseUrl: "ws://localhost:3000",
            }),
            profile: Option.none(),
            enabled: true,
          },
          connection: { phase: "connected", error: null, traceId: null },
          refusedRouteIds: [],
          serverConfig: null,
        },
      ]),
    ),
    providersByEnvironment: new Map([a, b].map((id) => [id, [provider]])),
    loadBalancingSettings: { loadBalancingWeights: {} },
    referencedThreadContexts: [],
    activeProviderInstanceId: provider.instanceId,
    selectedProvider: provider.driver,
    composerHasAttachments: false,
    activeProjectKey: "project",
    activeProjectIsScratch: false,
    projectGroupingSettings: DEFAULT_UNIFIED_SETTINGS,
    sendInFlightRef: { current: false },
  };
  const holdProjectFile = () => {
    const pending = Atom.make<AsyncResult.AsyncResult<ProjectReadFileResult, never>>(
      AsyncResult.initial(),
    ).pipe(Atom.keepAlive);
    readFile.mockReturnValue(pending as never);
    return (contents: string) => appAtomRegistry.set(pending, projectFileResult(contents));
  };
  return {
    a,
    b,
    draftId,
    input,
    store,
    state,
    hostResourcesSpy,
    listRefs,
    readFile,
    holdProjectFile,
    [Symbol.dispose]: () => stack.dispose(),
  };
}

function fanoutSetup() {
  const routing = setup();
  const { a, b, draftId, input, store, state } = routing;
  state.projects = [a, b].map((environmentId) => ({
    environmentId,
    id: input.draftThread!.projectId,
    title: "Project",
    workspaceRoot: "/workspace/project",
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-11-10T01:00:00.000Z",
    updatedAt: "2026-11-10T01:00:00.000Z",
  }));
  const models = (...names: string[]) =>
    names.map((model) => createModelSelection(ProviderInstanceId.make("codex"), model));
  store.setDraftThreadContext(draftId, {
    multipleModelSelections: models("gpt-6.1-sol", "gpt-6.1-luna"),
    environmentSelection: "manual",
    loadBalancedEnvironmentId: null,
    branch: "main",
    envMode: "worktree",
  });
  return { ...routing, models };
}

interface HarnessProps {
  input: Parameters<typeof useDraftEnvironmentRouting>[0];
  onPrepared?: (ready: boolean | "changed" | null) => void;
}

function Harness(props: HarnessProps) {
  return (
    <AppAtomRegistryProvider>
      <RoutingProbe {...props} />
    </AppAtomRegistryProvider>
  );
}

function RoutingProbe({ input, onPrepared }: HarnessProps) {
  const routing = useDraftEnvironmentRouting(input);
  const draft = useComposerDraftStore((state) => state.getDraftSession(input.draftId!));
  const selections = draft?.multipleModelSelections;
  return (
    <>
      <output>
        {selections?.map((selection) => selection.model).join(", ") ?? "single model"}
      </output>
      {input.logicalProjectEnvironments.map(({ environmentId }) => (
        <button
          key={environmentId}
          onClick={() => routing.onEnvironmentChangeStable(environmentId)}
        >
          Switch to {environmentId}
        </button>
      ))}
      <span>{draft?.environmentId}</span>
      <button onClick={routing.onAutoEnvironmentStable}>Auto balance</button>
      <button
        disabled={routing.isEnvironmentChanging}
        onClick={async () => {
          const ready = await routing.refreshBeforeSend();
          onPrepared?.(ready);
        }}
      >
        Send
      </button>
    </>
  );
}

it("keeps the selected models when the draft switches machine by hand", async () => {
  using fixture = fanoutSetup();
  const { a, b, draftId, input, store, models } = fixture;
  await using screen = await render(
    <Harness
      input={{ ...input, automaticEnvironment: false, draftThread: store.getDraftSession(draftId) }}
    />,
  );
  await expect.element(screen.getByText("gpt-6.1-sol, gpt-6.1-luna")).toBeInTheDocument();
  await screen.getByRole("button", { name: `Switch to ${b}` }).click();
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  await expect.element(screen.getByText("gpt-6.1-sol, gpt-6.1-luna")).toBeInTheDocument();
  expect(store.getComposerDraft(draftId)?.prompt).toBe("Keep this prompt");

  // Changes made on the new machine come back with the draft.
  await act(async () =>
    store.setDraftThreadContext(draftId, { multipleModelSelections: models("gpt-6.1-sol") }),
  );
  await screen.getByRole("button", { name: `Switch to ${a}` }).click();
  await expect.element(screen.getByText(a)).toBeInTheDocument();
  await expect.element(screen.getByText("gpt-6.1-sol", { exact: true })).toBeInTheDocument();
});

it.each([
  { name: "takes the destination default", explicit: false, remoteDefault: true, model: "luna" },
  { name: "keeps a model the user picked", explicit: true, remoteDefault: true, model: "sol" },
])("$name when the draft switches machine by hand", async ({ explicit, remoteDefault, model }) => {
  using fixture = fanoutSetup();
  const { b, draftId, input, store, state } = fixture;
  const codex = ProviderInstanceId.make("codex");
  state.projects = state.projects.map((project) =>
    project.environmentId === b && remoteDefault
      ? { ...project, defaultModelSelection: createModelSelection(codex, "luna") }
      : project,
  );
  store.setStickyModelSelection(createModelSelection(codex, "sol"));
  store.setModelSelection(draftId, createModelSelection(codex, "sol"), { explicit });
  await using screen = await render(
    <Harness
      input={{ ...input, automaticEnvironment: false, draftThread: store.getDraftSession(draftId) }}
    />,
  );
  await screen.getByRole("button", { name: `Switch to ${b}` }).click();
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  const draft = store.getComposerDraft(draftId);
  expect(draft?.activeProvider).toBe(codex);
  expect(draft?.modelSelectionByProvider[codex]?.model).toBe(model);
  expect(draft?.modelSelectionExplicit === true).toBe(explicit);
});

it.each([
  { name: "takes the destination's default workspace", explicit: false, expected: "worktree" },
  { name: "keeps a workspace the user picked", explicit: true, expected: "local" },
])("$name when the draft switches machine by hand", async ({ explicit, expected }) => {
  using fixture = fanoutSetup();
  const { b, draftId, input, store, state } = fixture;
  state.projects = state.projects.map((project) =>
    project.environmentId === b
      ? { ...project, defaultThreadEnvMode: "worktree" as const }
      : project,
  );
  store.setDraftThreadContext(draftId, {
    envMode: "local",
    startFromOrigin: false,
    ...(explicit ? { workspaceExplicit: true } : {}),
  });
  await using screen = await render(
    <Harness
      input={{ ...input, automaticEnvironment: false, draftThread: store.getDraftSession(draftId) }}
    />,
  );
  await screen.getByRole("button", { name: `Switch to ${b}` }).click();
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  expect(store.getDraftSession(draftId)?.envMode).toBe(expected);
});
