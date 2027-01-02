import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderAuthState,
  type ProviderInstallState,
  type ServerProvider,
} from "@cheche/contracts";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { act, render } from "../../../test/render";

const setup = vi.hoisted(() => ({
  auth: null as ProviderAuthState | null,
  authError: null as string | null,
  installation: null as ProviderInstallState | null,
  authState: vi.fn(() => "auth"),
  installState: vi.fn(() => "installation"),
  startAuth: vi.fn(),
  completeAuth: vi.fn(),
  respondAuth: vi.fn(),
  cancelAuth: vi.fn(),
  logoutAuth: vi.fn(),
  startInstall: vi.fn(),
  cancelInstall: vi.fn(),
  removeInstall: vi.fn(),
  copy: vi.fn(),
}));

vi.mock(import("../../hooks/useCopyToClipboard"), async (original) => ({
  ...(await original()),
  writeTextToClipboard: setup.copy,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      providerAuthState: setup.authState as never,
      providerInstallState: setup.installState as never,
      startProviderAuth: setup.startAuth as never,
      completeProviderAuth: setup.completeAuth as never,
      respondProviderAuth: setup.respondAuth as never,
      cancelProviderAuth: setup.cancelAuth as never,
      logoutProviderAuth: setup.logoutAuth as never,
      startProviderInstall: setup.startInstall as never,
      cancelProviderInstall: setup.cancelInstall as never,
      removeProviderInstallation: setup.removeInstall as never,
    },
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) => command) as never,
}));
const queryListeners = vi.hoisted(() => new Set<() => void>());
vi.mock(import("../../state/query"), async (original) => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    queryListeners.add(listener);
    return () => queryListeners.delete(listener);
  };
  return {
    ...(await original()),
    useEnvironmentQuery: ((atom: string | null) => ({
      data: useSyncExternalStore(subscribe, () =>
        atom === null ? null : atom === "auth" ? setup.auth : setup.installation,
      ),
      error: atom === "auth" ? setup.authError : null,
      isPending: false,
      refresh: vi.fn(),
    })) as never,
  };
});
const publish = () =>
  act(async () => {
    for (const listener of queryListeners) listener();
  });
import { ProviderSetupSection } from "./ProviderSetupSection";

const environmentId = EnvironmentId.make("remote-google");
const instanceId = ProviderInstanceId.make("antigravity_work");
const provider: ServerProvider = {
  instanceId,
  driver: ProviderDriverKind.make("antigravity"),
  installed: true,
  enabled: true,
  version: "test-version",
  status: "error",
  auth: { status: "unauthenticated" },
  checkedAt: "2026-09-02T00:00:00.000Z",
  models: [],
  skills: [],
  slashCommands: [],
  setup: { canAuthenticate: true, canInstall: true },
};

function authState(patch: Partial<ProviderAuthState> = {}): ProviderAuthState {
  return {
    instanceId,
    phase: "waiting",
    flowId: "flow-1",
    authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=test-only",
    expiresAt: "2026-09-02T00:05:00.000Z",
    message: null,
    ...patch,
  };
}

interface SectionOptions {
  readOnly?: boolean;
  provider?: ServerProvider;
  enabled?: boolean;
  binaryPath?: string;
}

function section(options: SectionOptions = {}) {
  return (
    <ProviderSetupSection
      environmentId={environmentId}
      environmentLabel="Remote Google device"
      instanceId={instanceId}
      provider={options.provider ?? provider}
      binaryPath={options.binaryPath}
      enabled={options.enabled ?? true}
      readOnly={options.readOnly ?? false}
      onEnable={vi.fn()}
      displayName="Antigravity"
      managedRuntime
    />
  );
}

async function renderSetup(options: SectionOptions = {}) {
  const screen = await render(section(options));
  const { container } = screen;
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find(
      (element) => element.textContent === label || element.getAttribute("aria-label") === label,
    ) ?? null;
  return Object.assign(screen, {
    button,
    async click(label: string) {
      const target = button(label);
      expect(target, `button ${label}`).not.toBeNull();
      expect(target!.disabled, `${label} disabled`).toBe(false);
      await act(async () => target!.click());
    },
    occurrences: (text: string) => (container.textContent ?? "").split(text).length - 1,
    callbackInput: () =>
      container.querySelector<HTMLInputElement>(`[id="provider-callback-${instanceId}"]`)!,
  });
}

function resetSetup() {
  vi.clearAllMocks();
  setup.auth = authState();
  setup.authError = null;
  setup.installation = {
    driver: ProviderDriverKind.make("antigravity"),
    operationId: null,
    phase: "idle",
    downloadedBytes: 0,
    totalBytes: null,
    version: null,
    installedVersion: null,
    canRemove: false,
    message: null,
  };
  for (const command of [
    setup.startAuth,
    setup.completeAuth,
    setup.cancelAuth,
    setup.logoutAuth,
    setup.startInstall,
    setup.cancelInstall,
    setup.removeInstall,
  ]) {
    command.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  }
  setup.copy.mockReset().mockResolvedValue(true);
  setup.respondAuth.mockReset().mockResolvedValue({ _tag: "Success" });
}

describe("Provider sign-in", () => {
  it("starts a fresh Claude code flow if localhost is unavailable and submits only that flow's code", async () => {
    resetSetup();
    const url = "https://claude.ai/oauth/authorize?state=test-only";
    const browser = { type: "browser", id: "browser", url, requiresConsent: false } as const;
    setup.auth = authState({
      authorizationUrl: url,
      interaction: { ...browser, acceptsCallback: false },
    });
    await using screen = await renderSetup({
      provider: { ...provider, driver: ProviderDriverKind.make("claudeAgent") },
    });
    expect(screen.callbackInput()).toBeNull();
    await screen.click("Sign-in options");
    await page.getByRole("menuitem", { name: "Restart sign-in with a code" }).click();
    expect(setup.cancelAuth).toHaveBeenCalledWith({
      environmentId,
      input: { instanceId, flowId: "flow-1" },
    });
    expect(setup.startAuth).toHaveBeenCalledWith({
      environmentId,
      input: { instanceId, callbackMode: "client" },
    });
    setup.auth = authState({
      authorizationUrl: url,
      flowId: "code-flow",
      interaction: { ...browser, acceptsCallback: true },
    });
    await publish();
    const input = screen.callbackInput();
    expect(input.type).toBe("password");
    await userEvent.fill(input, "  test-code#test-state  ");
    await screen.click("Continue");
    expect(setup.completeAuth).toHaveBeenCalledWith({
      environmentId,
      input: { instanceId, flowId: "code-flow", callbackUrl: "test-code#test-state" },
    });
    expect(input.value).toBe("");
  });

  it("copies the active link and records requested browser consent only after a successful copy", async () => {
    resetSetup();
    const url = "https://accounts.google.com/test";
    setup.auth = authState({
      interaction: { type: "browser", id: "browser", url, requiresConsent: true },
    });
    setup.copy.mockRejectedValueOnce(new Error("clipboard unavailable"));
    await using screen = await renderSetup();
    await screen.click("Sign-in options");
    await page.getByRole("menuitem", { name: "Copy sign-in link" }).click();
    expect(setup.copy).toHaveBeenCalledWith(url, expect.anything());
    expect(setup.respondAuth).not.toHaveBeenCalled();
    await screen.click("Sign-in options");
    await page.getByRole("menuitem", { name: "Copy sign-in link" }).click();
    expect(setup.respondAuth).toHaveBeenCalledWith({
      environmentId,
      input: {
        instanceId,
        flowId: "flow-1",
        interactionId: "browser",
        response: { type: "browser", action: "accept" },
      },
    });
  });

  it("offers only a trusted Google challenge and never exposes a redirect in a verification error", async () => {
    resetSetup();
    const challenge = "https://accounts.google.com/v3/signin/continue?plt=fixture";
    const failure = (url: string) =>
      authState({ phase: "failed", authorizationUrl: null, message: `VALIDATION_REQUIRED ${url}` });
    setup.auth = failure(challenge);
    await using screen = await renderSetup();
    const verify = screen.getByRole("link", { name: "Verify Google account" });
    await expect.element(verify).toHaveAttribute("href", challenge);
    setup.auth = failure(`${challenge}&continue=https://example.org`);
    await publish();
    await expect.element(verify).not.toBeInTheDocument();
    expect(screen.container.textContent).not.toContain("plt=fixture");
  });
});

describe("Antigravity setup", () => {
  it("waits for verified auth after submitting a callback to the selected environment", async () => {
    resetSetup();
    const callbackUrl = "http://127.0.0.1:5555/?state=test-only&code=test-only";
    await using screen = await renderSetup();
    await userEvent.fill(screen.callbackInput(), callbackUrl);
    await screen.click("Continue");

    expect(setup.completeAuth).toHaveBeenCalledWith({
      environmentId,
      input: { instanceId, flowId: "flow-1", callbackUrl },
    });
    expect(screen.occurrences("Signed in.")).toBe(0);
    expect(screen.callbackInput().value).toBe("");

    setup.auth = authState({ phase: "verifying", authorizationUrl: null });
    await publish();
    expect(screen.occurrences("Signed in.")).toBe(0);
    setup.auth = authState({ phase: "succeeded", authorizationUrl: null });
    await screen.rerender(
      section({
        provider: { ...provider, status: "ready", auth: { status: "authenticated" } },
      }),
    );
    expect(screen.occurrences("Signed in.")).toBe(1);
  });

  it("keeps installation enabled and skips providerAuthState when sign-in is unsupported", async () => {
    resetSetup();
    setup.auth = null;
    setup.authError = "This provider does not support sign-in in CheCode.";
    const openCodeId = ProviderInstanceId.make("opencode");
    await using screen = await renderSetup({
      provider: {
        ...provider,
        instanceId: openCodeId,
        driver: ProviderDriverKind.make("opencode"),
        installed: false,
        setup: { canAuthenticate: false, canInstall: true },
      },
    });

    expect(setup.authState).not.toHaveBeenCalled();
    expect(screen.occurrences("This provider does not support sign-in in CheCode.")).toBe(0);
    await screen.click("Install Antigravity");
    expect(setup.startInstall).toHaveBeenCalledOnce();
  });
});
