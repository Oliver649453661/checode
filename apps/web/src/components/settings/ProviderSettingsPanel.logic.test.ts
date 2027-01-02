import {
  AuthProvidersManageScope,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettings,
} from "@cheche/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildProviderEnvironmentOptions,
  providerInstanceFieldsDropped,
  buildProviderInstanceOverridePatch,
  resolveRemoteOperateAccess,
  resolveSelectedProviderEnvironmentId,
  supportsProviderAuthQuery,
  usesManagedCliSetupSection,
} from "./ProviderSettingsPanel.logic";

it("detects an older host discarding an explicit opt-out of background usage", () => {
  const driver = ProviderDriverKind.make("claudeAgent");
  const request = { driver, config: { backgroundCompactionEnabled: false } };
  expect(providerInstanceFieldsDropped(request, { driver, config: {} })).toBe(true);
  expect(providerInstanceFieldsDropped(request, request)).toBe(false);
});

describe("buildProviderInstanceOverridePatch", () => {
  const projectId = ProjectId.make("project-a");
  const instanceId = ProviderInstanceId.make("codex_work");

  it("writes the same choice to every checkout of the project", () => {
    const siblingId = ProjectId.make("project-a-worktree");
    const settings: Pick<ServerSettings, "projectSettingsOverrides"> = {
      projectSettingsOverrides: {
        [siblingId]: { newWorktreesStartFromOrigin: true },
      },
    };

    expect(
      buildProviderInstanceOverridePatch(settings, [projectId, siblingId], instanceId, false),
    ).toEqual({
      [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      [siblingId]: {
        newWorktreesStartFromOrigin: true,
        providerInstances: { [instanceId]: { enabled: false } },
      },
    });
  });

  it("sends providerInstances: {} explicitly when clearing the last instance override leaves other keys", () => {
    const settings: Pick<ServerSettings, "projectSettingsOverrides"> = {
      projectSettingsOverrides: {
        [projectId]: {
          newWorktreesStartFromOrigin: true,
          providerInstances: { [instanceId]: { enabled: true } },
        },
      },
    };

    expect(
      buildProviderInstanceOverridePatch(settings, [projectId], instanceId, undefined),
    ).toEqual({
      [projectId]: { newWorktreesStartFromOrigin: true, providerInstances: {} },
    });
  });
});

describe("remote operate access", () => {
  it("does not treat the old orchestration grant as provider management", () => {
    expect(
      resolveRemoteOperateAccess({
        session: {
          authenticated: true,
          scopes: ["orchestration:operate"],
          auth: { serverUpdateScope: "environment:maintain" },
        },
        isPending: false,
        hasError: false,
      }),
    ).toBe("denied");
  });

  it("accepts the orchestration grant from a server that predates providers:manage", () => {
    expect(
      resolveRemoteOperateAccess({
        session: { authenticated: true, scopes: ["orchestration:operate"], auth: {} },
        isPending: false,
        hasError: false,
      }),
    ).toBe("granted");
  });
  it("derives access from the environment session's granted scopes", () => {
    expect(
      resolveRemoteOperateAccess({
        session: { authenticated: true, scopes: [AuthProvidersManageScope] },
        isPending: false,
        hasError: false,
      }),
    ).toBe("granted");
    expect(
      resolveRemoteOperateAccess({
        session: { authenticated: true, scopes: ["orchestration:read"] },
        isPending: false,
        hasError: false,
      }),
    ).toBe("denied");
    expect(
      resolveRemoteOperateAccess({
        session: { authenticated: false },
        isPending: false,
        hasError: false,
      }),
    ).toBe("denied");
  });
});

describe("buildProviderEnvironmentOptions", () => {
  it("orders pinned environments ahead of the primary and unpinned environments", () => {
    const primary = EnvironmentId.make("env-primary");
    const alpha = EnvironmentId.make("env-alpha");
    const zeta = EnvironmentId.make("env-zeta");
    const beta = EnvironmentId.make("env-beta");

    const ordered = buildProviderEnvironmentOptions(
      [
        { environmentId: alpha, label: "Alpha" },
        { environmentId: primary, label: "Primary" },
        { environmentId: zeta, label: "Zeta", pinned: true },
        { environmentId: beta, label: "Beta", pinned: true },
      ],
      primary,
    );

    expect(ordered.map((env) => env.environmentId)).toEqual([beta, zeta, primary, alpha]);
    // Implicit selection ignores pin order so pinning does not silently switch the active server.
    expect(resolveSelectedProviderEnvironmentId(ordered, null, null)).toBe(alpha);
  });
});

describe("provider setup routing and auth query guards", () => {
  it("routes managed third-party CLIs to ManagedCliSetupSection while preserving Antigravity and Codex", () => {
    for (const driver of ["opencode", "pi", "kiro", "muse", "claudeAgent"] as const) {
      expect(
        usesManagedCliSetupSection(driver, {
          setup: { canAuthenticate: driver === "claudeAgent", canInstall: true },
        }),
      ).toBe(true);
    }
    expect(
      usesManagedCliSetupSection("fx", { setup: { canAuthenticate: false, canInstall: true } }),
    ).toBe(true);
    expect(
      usesManagedCliSetupSection("fx", { setup: { canAuthenticate: false, canInstall: false } }),
    ).toBe(false);
    expect(
      usesManagedCliSetupSection("muse", { setup: { canAuthenticate: false, canInstall: false } }),
    ).toBe(false);
    expect(
      usesManagedCliSetupSection("antigravity", {
        setup: { canAuthenticate: true, canInstall: true },
      }),
    ).toBe(false);
    expect(
      usesManagedCliSetupSection("codex", { setup: { canAuthenticate: true, canInstall: true } }),
    ).toBe(false);
  });

  it("skips providerAuthState queries when a provider does not advertise in-app sign-in", () => {
    expect(supportsProviderAuthQuery(undefined)).toBe(false);
    expect(
      supportsProviderAuthQuery({
        driver: ProviderDriverKind.make("opencode"),
        installed: false,
        auth: { status: "unknown" },
        setup: { canAuthenticate: false, canInstall: true },
      }),
    ).toBe(false);
    expect(
      supportsProviderAuthQuery({
        driver: ProviderDriverKind.make("pi"),
        installed: false,
        auth: { status: "unknown" },
        setup: { canAuthenticate: false, canInstall: true },
      }),
    ).toBe(false);
    expect(
      supportsProviderAuthQuery({
        driver: ProviderDriverKind.make("claudeAgent"),
        installed: false,
        auth: { status: "unauthenticated" },
        setup: { canAuthenticate: true, canInstall: true },
      }),
    ).toBe(true);
    expect(
      supportsProviderAuthQuery({
        driver: ProviderDriverKind.make("acpRegistry"),
        installed: true,
        auth: { status: "unknown" },
        setup: { canAuthenticate: false, canInstall: false },
      }),
    ).toBe(true);
    expect(
      supportsProviderAuthQuery({
        driver: ProviderDriverKind.make("acpRegistry"),
        installed: false,
        auth: { status: "unknown" },
        setup: { canAuthenticate: false, canInstall: false },
      }),
    ).toBe(false);
  });
});
