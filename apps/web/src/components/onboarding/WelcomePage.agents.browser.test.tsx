import { RegistryContext } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthTerminalOperateScope,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type AuthSessionState,
  type ProviderAuthState,
  type ProviderInstallState,
  type ServerProvider,
} from "@cheche/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { userEvent } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { act, render } from "../../../test/render";

type SessionResult = AsyncResult.AsyncResult<AuthSessionState, Error>;
type Live<A> = Atom.Writable<AsyncResult.AsyncResult<A | null, never>>;
const state = vi.hoisted(() => ({
  session: null as unknown,
  providers: null as unknown,
  config: null as unknown,
  installs: new Map<string, unknown>(),
  auths: new Map<string, unknown>(),
  refreshProviders: vi.fn(),
  mutateProviderInstance: vi.fn(),
  startProviderInstall: vi.fn(),
  cancelProviderInstall: vi.fn(),
  startProviderAuth: vi.fn(),
  respondProviderAuth: vi.fn(),
  completeProviderAuth: vi.fn(),
  cancelProviderAuth: vi.fn(),
  openTerminal: vi.fn(),
  writeTerminal: vi.fn(),
  closeTerminal: vi.fn(),
  openExternal: vi.fn(),
}));

vi.mock(import("@cheche/client-runtime/state/session"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    createEnvironmentSessionAtoms: ((runtime: never) => ({
      ...actual.createEnvironmentSessionAtoms(runtime),
      sessionStateAtom: () => state.session,
    })) as never,
  };
});
vi.mock(import("../../cloud/publicConfig"), async (original) => ({
  ...(await original()),
  hasCloudPublicConfig: () => false,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    environments: [{ environmentId: "primary", label: "primary" }],
  })) as never,
  usePrimaryEnvironmentId: (() => "primary") as never,
}));
vi.mock(import("../../localApi"), async (original) => ({
  ...(await original()),
  ensureLocalApi: (() => ({ shell: { openExternal: state.openExternal } })) as never,
}));
// Each instance's install and sign-in stream, which a test drives by setting its atom.
function liveAtom(map: Map<string, unknown>, instanceId: string) {
  let atom = map.get(instanceId);
  if (atom === undefined) {
    atom = Atom.make(AsyncResult.success(null)).pipe(Atom.keepAlive);
    map.set(instanceId, atom);
  }
  return atom;
}
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  type Target = { input: { instanceId: string } };
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      providersValueAtom: (() => state.providers) as never,
      configValueAtom: (() => state.config) as never,
      providerInstallState: ((target: Target) =>
        liveAtom(state.installs, target.input.instanceId)) as never,
      providerAuthState: ((target: Target) =>
        liveAtom(state.auths, target.input.instanceId)) as never,
      refreshProviders: "refreshProviders" as never,
      mutateProviderInstance: "mutateProviderInstance" as never,
      startProviderInstall: "startProviderInstall" as never,
      cancelProviderInstall: "cancelProviderInstall" as never,
      startProviderAuth: "startProviderAuth" as never,
      respondProviderAuth: "respondProviderAuth" as never,
      completeProviderAuth: "completeProviderAuth" as never,
      cancelProviderAuth: "cancelProviderAuth" as never,
    },
  };
});
vi.mock(import("../../state/terminal"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    terminalEnvironment: {
      ...actual.terminalEnvironment,
      open: "openTerminal",
      write: "writeTerminal",
      close: "closeTerminal",
    } as never,
  };
});
vi.mock(import("../ThreadTerminalDrawer"), async (original) => ({
  ...(await original()),
  TerminalViewport: () => <div />,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: string) =>
    typeof command === "string"
      ? state[command as keyof typeof state]
      : vi.fn().mockResolvedValue(AsyncResult.success(undefined))) as never,
}));

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { WelcomePage } from "./WelcomePage";

const primaryId = EnvironmentId.make("primary");
const CAN_SET_UP = { canInstall: true, canAuthenticate: true } as const;

function agent(
  id: "claudeAgent" | "codex" | "antigravity",
  displayName: string,
  overrides: Partial<ServerProvider> = {},
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(id),
    driver: ProviderDriverKind.make(id),
    displayName,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    setup: CAN_SET_UP,
    ...overrides,
  };
}
const notInstalled = { installed: false, status: "error", auth: { status: "unknown" } } as const;
const signedOut = { status: "error", auth: { status: "unauthenticated" } } as const;

function install(overrides: Partial<ProviderInstallState>): ProviderInstallState {
  return {
    driver: ProviderDriverKind.make("codex"),
    operationId: "install",
    phase: "downloading",
    downloadedBytes: 0,
    totalBytes: null,
    version: null,
    installedVersion: null,
    canRemove: false,
    message: null,
    ...overrides,
  };
}

function signIn(instanceId: string, overrides: Partial<ProviderAuthState>): ProviderAuthState {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    phase: "waiting",
    flowId: `${instanceId}-flow`,
    authorizationUrl: null,
    expiresAt: null,
    message: null,
    methods: [],
    ...overrides,
  };
}

const setProviders = (providers: ReadonlyArray<ServerProvider>) =>
  appAtomRegistry.set(state.providers as Atom.Writable<ReadonlyArray<ServerProvider>>, providers);
const setInstall = (instanceId: string, value: ProviderInstallState) =>
  appAtomRegistry.set(
    liveAtom(state.installs, instanceId) as Live<ProviderInstallState>,
    AsyncResult.success(value),
  );
const setAuth = (instanceId: string, value: ProviderAuthState) =>
  appAtomRegistry.set(
    liveAtom(state.auths, instanceId) as Live<ProviderAuthState>,
    AsyncResult.success(value),
  );

function pageText() {
  return document.body.textContent ?? "";
}

function button(label: string) {
  const found = [...document.querySelectorAll("button")].find(
    (element) =>
      element.textContent?.trim() === label || element.getAttribute("aria-label") === label,
  );
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}

function screenInput(label: string) {
  const found = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  if (!found) throw new Error(`Missing input: ${label}`);
  return found;
}

async function click(label: string) {
  const target = button(label);
  expect(target.disabled).toBe(false);
  await act(async () => target.click());
}

// The mocked modules read `state`, so every test starts by replacing all of it.
// Antigravity is off until turned on; these computers have it on unless a test says otherwise.
const ANTIGRAVITY_ON = {
  [ProviderInstanceId.make("antigravity")]: {
    driver: ProviderDriverKind.make("antigravity"),
    enabled: true,
  },
};

function setup(
  providers: ReadonlyArray<ServerProvider>,
  providerInstances: object = ANTIGRAVITY_ON,
) {
  const session: AuthSessionState = {
    authenticated: true,
    scopes: [
      AuthOrchestrationReadScope,
      AuthOrchestrationOperateScope,
      AuthProvidersManageScope,
      AuthTerminalOperateScope,
    ],
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["bearer-access-token"],
      sessionCookieName: "che_session",
    },
  };
  state.session = Atom.make<SessionResult>(AsyncResult.success(session)).pipe(Atom.keepAlive);
  state.providers = Atom.make<ReadonlyArray<ServerProvider>>(providers).pipe(Atom.keepAlive);
  state.config = Atom.make({
    cwd: "/Users/dev",
    environment: { platform: { os: "darwin" } },
    keybindings: [],
    settings: { providerInstances, projectSettingsOverrides: {} },
  }).pipe(Atom.keepAlive);
  state.installs.clear();
  state.auths.clear();
  const ok = AsyncResult.success(undefined);
  for (const command of [
    state.refreshProviders,
    state.mutateProviderInstance,
    state.cancelProviderInstall,
    state.respondProviderAuth,
    state.completeProviderAuth,
    state.cancelProviderAuth,
    state.openTerminal,
    state.writeTerminal,
    state.closeTerminal,
  ]) {
    command.mockReset().mockResolvedValue(ok);
  }
  state.startProviderInstall
    .mockReset()
    .mockImplementation(async ({ input }: { input: { instanceId: string } }) => {
      const started = install({ operationId: `${input.instanceId}-install` });
      setInstall(input.instanceId, started);
      return AsyncResult.success(started);
    });
  state.startProviderAuth.mockReset();
  state.openExternal.mockReset().mockResolvedValue(undefined);
}

// Each sign-in starts with the interaction the test gives that agent.
function signInsStartWith(interactions: Record<string, Partial<ProviderAuthState>>) {
  state.startProviderAuth.mockImplementation(
    async ({ input }: { input: { instanceId: string } }) => {
      const started = signIn(input.instanceId, interactions[input.instanceId] ?? {});
      setAuth(input.instanceId, started);
      return AsyncResult.success(started);
    },
  );
}

async function mountWelcome() {
  return render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <WelcomePage environmentId={primaryId} onDone={() => {}} />
    </RegistryContext.Provider>,
  );
}

const claudeBrowser = (acceptsCallback: boolean): Partial<ProviderAuthState> => ({
  methods: [
    { id: "claudeai", name: "Claude subscription", description: null, type: "agent" },
    { id: "console", name: "Anthropic Console", description: null, type: "agent" },
    { id: "sso", name: "Single sign-on", description: null, type: "agent" },
  ],
  interaction: {
    type: "browser",
    id: "browser",
    url: "https://claude.ai/oauth/authorize?code=true",
    requiresConsent: false,
    acceptsCallback,
  },
});

it("signs in to Claude Code with a pasted code, opening claude.ai only when asked", async () => {
  setup([
    agent("claudeAgent", "Claude Code", signedOut),
    agent("codex", "Codex", notInstalled),
    agent("antigravity", "Antigravity", notInstalled),
  ]);
  signInsStartWith({ claudeAgent: claudeBrowser(true) });
  await using _screen = await mountWelcome();

  await click("Set up Claude Code");
  await vi.waitFor(() => expect(state.startProviderAuth).toHaveBeenCalledOnce());
  expect(state.startProviderAuth.mock.calls[0]![0].input).toEqual({
    instanceId: "claudeAgent",
    callbackMode: "client",
  });
  await vi.waitFor(() => expect(pageText()).toContain("This opens claude.ai in a new tab."));
  expect(state.openExternal).not.toHaveBeenCalled();
  expect(state.startProviderInstall).not.toHaveBeenCalled();

  await click("Open claude.ai");
  expect(state.openExternal).toHaveBeenCalledWith("https://claude.ai/oauth/authorize?code=true");
  await userEvent.type(screenInput("Code from claude.ai"), "pasted-code#state");
  await click("Finish");
  expect(state.completeProviderAuth).toHaveBeenCalledWith({
    environmentId: primaryId,
    input: {
      instanceId: "claudeAgent",
      flowId: "claudeAgent-flow",
      callbackUrl: "pasted-code#state",
    },
  });

  await act(async () => {
    setAuth("claudeAgent", signIn("claudeAgent", { phase: "succeeded" }));
    setProviders([
      agent("claudeAgent", "Claude Code", { auth: { status: "authenticated", label: "Max plan" } }),
      agent("codex", "Codex", notInstalled),
      agent("antigravity", "Antigravity", notInstalled),
    ]);
  });
  // Projects open once an agent is ready.
  expect(pageText()).toContain("Bring in your projects");
  expect(state.openExternal).toHaveBeenCalledOnce();
});

it("moves on to the code once the link the shell could not open is copied, and not before", async () => {
  setup([agent("claudeAgent", "Claude Code", signedOut), agent("codex", "Codex")]);
  signInsStartWith({ claudeAgent: claudeBrowser(true) });
  state.openExternal.mockRejectedValue(new Error("No browser."));
  await using _screen = await mountWelcome();
  using writeText = vi
    .spyOn(navigator.clipboard, "writeText")
    .mockRejectedValueOnce(new Error("Denied."));
  using copyFailed = vi.spyOn(console, "error").mockImplementation(() => {});

  await click("Set up Claude Code");
  await vi.waitFor(() => expect(pageText()).toContain("This opens claude.ai in a new tab."));
  await click("Open claude.ai");
  await vi.waitFor(() => expect(pageText()).toContain("Could not open the sign-in page."));
  await click("Copy link");
  await vi.waitFor(() => expect(copyFailed).toHaveBeenCalled());
  expect(document.querySelector('input[aria-label="Code from claude.ai"]')).toBeNull();

  writeText.mockResolvedValue(undefined);
  await click("Copy link");
  await vi.waitFor(() => screenInput("Code from claude.ai"));
  expect(writeText).toHaveBeenLastCalledWith("https://claude.ai/oauth/authorize?code=true");
  // The row still says what to do with the copied link.
  expect(pageText()).toContain("Copy the link and open it in your browser.");
  expect(pageText()).not.toContain("claude.ai opened");
});

it("stops a sign-in that was still starting when setup is cancelled", async () => {
  setup([agent("claudeAgent", "Claude Code", signedOut), agent("codex", "Codex")]);
  const started = Promise.withResolvers<unknown>();
  state.startProviderAuth.mockReturnValue(started.promise);
  await using _screen = await mountWelcome();

  await click("Set up Claude Code");
  await vi.waitFor(() => expect(state.startProviderAuth).toHaveBeenCalledOnce());
  await click("Cancel setup: Claude Code");
  expect(state.cancelProviderAuth).not.toHaveBeenCalled();
  await act(async () => started.resolve(AsyncResult.success(signIn("claudeAgent", {}))));
  await vi.waitFor(() =>
    expect(state.cancelProviderAuth).toHaveBeenCalledWith({
      environmentId: primaryId,
      input: { instanceId: "claudeAgent", flowId: "claudeAgent-flow" },
    }),
  );
});

it("keeps the sign-in a second Set up was given when the cancelled start answers late", async () => {
  setup([agent("claudeAgent", "Claude Code", signedOut), agent("codex", "Codex")]);
  const first = Promise.withResolvers<unknown>();
  const second = Promise.withResolvers<unknown>();
  state.startProviderAuth.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  await using _screen = await mountWelcome();

  await click("Set up Claude Code");
  await vi.waitFor(() => expect(state.startProviderAuth).toHaveBeenCalledOnce());
  await click("Cancel setup: Claude Code");
  await click("Set up Claude Code");
  await vi.waitFor(() => expect(state.startProviderAuth).toHaveBeenCalledTimes(2));
  // The server gives the running flow to both starts.
  const flow = AsyncResult.success(signIn("claudeAgent", {}));
  await act(async () => first.resolve(flow));
  await act(async () => second.resolve(flow));
  expect(state.cancelProviderAuth).not.toHaveBeenCalled();
});

it("stops an install that was still starting when setup is cancelled", async () => {
  setup([agent("claudeAgent", "Claude Code", notInstalled), agent("codex", "Codex")]);
  const started = Promise.withResolvers<unknown>();
  state.startProviderInstall.mockReturnValueOnce(started.promise);
  await using _screen = await mountWelcome();

  await click("Set up Claude Code");
  await vi.waitFor(() => expect(state.startProviderInstall).toHaveBeenCalledOnce());
  await click("Cancel setup: Claude Code");
  expect(state.cancelProviderInstall).not.toHaveBeenCalled();
  await act(async () =>
    started.resolve(AsyncResult.success(install({ operationId: "claudeAgent-install" }))),
  );
  await vi.waitFor(() =>
    expect(state.cancelProviderInstall).toHaveBeenCalledWith({
      environmentId: primaryId,
      input: { instanceId: "claudeAgent", operationId: "claudeAgent-install" },
    }),
  );
});

it("shows why an install could not start, and never treats or stops another instance's install as its own", async () => {
  setup([agent("codex", "Codex", notInstalled), agent("claudeAgent", "Claude Code")]);
  const busy = "Another Codex install is running on this computer. Try again when it finishes.";
  state.startProviderInstall.mockResolvedValueOnce(
    AsyncResult.failure(Cause.fail(new Error(busy))),
  );
  await using _screen = await mountWelcome();

  // The driver's install stream shows an install another Codex instance started.
  await act(async () => setInstall("codex", install({ operationId: "codex-work-install" })));
  expect(pageText()).not.toContain("Installing");
  await click("Set up Codex");
  await vi.waitFor(() => expect(pageText()).toContain(busy));
  expect(pageText()).not.toContain("Installing");
  button("Retry");
  await click("Cancel setup: Codex");
  await act(async () => {});
  expect(state.cancelProviderInstall).not.toHaveBeenCalled();
});
