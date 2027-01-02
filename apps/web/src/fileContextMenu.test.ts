import {
  AuthOrchestrationOperateScope,
  type AuthSessionState,
  EnvironmentId,
  type ServerConfig,
} from "@cheche/contracts";
import {
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionProfile,
  SshConnectionTarget,
  type EnvironmentPresentation,
} from "@cheche/client-runtime/connection";
import { RegistryContext } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { GTProvider } from "gt-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import * as editorMenuIcons from "./editorMenuIcons";
import { useFileContextMenu } from "./fileContextMenu";
import { initializeI18n } from "./i18n/initializeI18n";
import { environmentPresentations } from "./state/presentation";
import { serverEnvironment } from "./state/server";
import { environmentSession } from "./state/session";
import { shellEnvironment } from "./state/shell";

initializeI18n();

const BASE_TARGET = {
  environmentId: EnvironmentId.make("environment-local"),
  filePath: "src/index.ts",
  workspaceRoot: "/workspace/project",
};

const SERVER_CONFIG = {
  availableEditors: ["cursor", "file-manager"],
  shellRevealInFileManager: true,
  shellRevealInFileManagerKind: "xdg-open",
  environment: { platform: { os: "linux" } },
} as unknown as ServerConfig;

const AUTH_SESSION: AuthSessionState = {
  authenticated: true,
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie"],
    sessionCookieName: "che_session",
  },
  scopes: [AuthOrchestrationOperateScope],
  sessionMethod: "browser-session-cookie",
  expiresAt: "2026-04-05T00:00:00.000Z" as never,
};

let presentation: EnvironmentPresentation | null;
let openInEditorSpy: ReturnType<typeof vi.fn<(input: unknown) => void>>;
let openExternalSpy: ReturnType<typeof vi.fn>;

function remotePresentation(
  route:
    | { readonly kind: "ssh"; readonly host: string; readonly username: string }
    | { readonly kind: "unavailable" },
): EnvironmentPresentation {
  const target =
    route.kind === "ssh"
      ? new SshConnectionTarget({
          environmentId: BASE_TARGET.environmentId,
          label: "Remote",
          connectionId: "ssh-remote",
        })
      : new RelayConnectionTarget({
          environmentId: BASE_TARGET.environmentId,
          label: "Remote",
        });
  const profile =
    route.kind === "ssh"
      ? Option.some(
          new SshConnectionProfile({
            connectionId: "ssh-remote",
            environmentId: BASE_TARGET.environmentId,
            label: "Remote",
            target: {
              alias: route.host,
              hostname: route.host,
              username: route.username,
              port: null,
            },
          }),
        )
      : Option.none();
  return {
    entry: {
      target,
      profile,
      enabled: true,
    },
    serverConfig: SERVER_CONFIG,
  } as unknown as EnvironmentPresentation;
}

function localPresentation(): EnvironmentPresentation {
  return {
    entry: {
      target: new PrimaryConnectionTarget({
        environmentId: BASE_TARGET.environmentId,
        label: "Local",
        httpBaseUrl: "http://127.0.0.1:3773",
        wsBaseUrl: "ws://127.0.0.1:3773",
      }),
      profile: Option.none(),
      enabled: true,
    },
    serverConfig: SERVER_CONFIG,
  } as unknown as EnvironmentPresentation;
}

function renderMenu(environmentId: EnvironmentId) {
  const registry = AtomRegistry.make();
  let menu!: ReturnType<typeof useFileContextMenu>;
  function Harness() {
    menu = useFileContextMenu(environmentId);
    return null;
  }
  renderToStaticMarkup(
    createElement(
      RegistryContext.Provider,
      { value: registry },
      createElement(GTProvider, { locale: "en", translations: {} }, createElement(Harness)),
    ),
  );
  return menu;
}

beforeEach(() => {
  presentation = localPresentation();
  openInEditorSpy = vi.fn();
  openExternalSpy = vi.fn(async () => true);
  vi.stubGlobal("window", {
    desktopBridge: { openExternal: openExternalSpy },
  });
  vi.stubGlobal("navigator", { platform: "Linux x86_64", userAgent: "Mozilla/5.0 (X11; Linux)" });
  vi.spyOn(editorMenuIcons, "useEditorMenuIcons").mockReturnValue(new Map());
  vi.spyOn(shellEnvironment.openInEditor, "run").mockImplementation((_registry, input) => {
    openInEditorSpy(input);
    return Effect.void;
  });
  vi.spyOn(serverEnvironment, "configValueAtom").mockImplementation(() => Atom.make(SERVER_CONFIG));
  vi.spyOn(environmentSession, "sessionStateAtom").mockImplementation(
    () => Atom.make(AsyncResult.success(AUTH_SESSION)) as never,
  );
  vi.spyOn(environmentPresentations, "presentationAtom").mockImplementation(() =>
    Atom.make(presentation),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("useFileContextMenu", () => {
  it.each<[string, EnvironmentPresentation | null]>([
    ["remote-unavailable", remotePresentation({ kind: "unavailable" })],
    ["unresolved", null],
  ])("offers no open actions when remote open is %s", async (_mode, nextPresentation) => {
    presentation = nextPresentation;
    const menu = renderMenu(BASE_TARGET.environmentId);

    expect(menu.buildItems(BASE_TARGET)).toEqual([]);
    await menu.activate("open", BASE_TARGET);
    await menu.activate("editor:vscode", BASE_TARGET);
    expect(openInEditorSpy).not.toHaveBeenCalled();
  });

  it("opens files over SSH remote links instead of on the server host", async () => {
    presentation = remotePresentation({ kind: "ssh", host: "box", username: "me" });
    const menu = renderMenu(BASE_TARGET.environmentId);

    expect(menu.buildItems(BASE_TARGET)).toEqual([
      {
        id: "open-with",
        label: "Open with",
        children: [{ id: "editor:vscode", label: "VS Code" }],
      },
    ]);
    await menu.activate("open", BASE_TARGET);
    await menu.activate("editor:vscode", BASE_TARGET);
    await menu.activate("editor:vscode", { ...BASE_TARGET, filePath: "src", isDirectory: true });
    expect(openInEditorSpy).not.toHaveBeenCalled();
    expect(openExternalSpy.mock.calls).toEqual([
      ["vscode://vscode-remote/ssh-remote+me%40box/workspace/project/src/index.ts:1:1"],
      ["vscode://vscode-remote/ssh-remote+me%40box/workspace/project/src?windowId=_blank"],
    ]);
  });

  it("opens files on the server host when remote open is local-exec", async () => {
    presentation = localPresentation();
    const menu = renderMenu(BASE_TARGET.environmentId);

    expect(menu.buildItems(BASE_TARGET).map((item) => item.id)).toEqual([
      "open",
      "reveal-in-folder",
      "open-with",
    ]);
    await menu.activate("open", BASE_TARGET);
    expect(openInEditorSpy).toHaveBeenCalledWith({
      environmentId: BASE_TARGET.environmentId,
      input: { cwd: "/workspace/project/src/index.ts", editor: "file-manager" },
    });
  });
});
