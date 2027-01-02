import {
  AuthOrchestrationOperateScope,
  type AuthSessionState,
  EditorId,
  EnvironmentAuthorizationError,
  EnvironmentId,
} from "@cheche/contracts";
import { RegistryContext } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, assert, beforeEach, expect, it, vi } from "vite-plus/test";

import { useOpenInPreferredEditor } from "./editorPreferences";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { environmentSession } from "./state/session";
import { shellEnvironment } from "./state/shell";

const primary = EnvironmentId.make("primary");
const secondary = EnvironmentId.make("secondary");

function createStorageStub(): Storage {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
    clear: () => store.clear(),
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  };
}

let allowed: Set<EnvironmentId>;
let storage: Storage;
let openInEditorSpy: ReturnType<typeof vi.fn<(input: unknown) => void>>;

function renderOpener(environmentId: EnvironmentId, availableEditors: readonly EditorId[]) {
  const registry = AtomRegistry.make();
  let opener!: ReturnType<typeof useOpenInPreferredEditor>;
  function Harness() {
    opener = useOpenInPreferredEditor(environmentId, availableEditors);
    return null;
  }
  renderToStaticMarkup(
    createElement(RegistryContext.Provider, { value: registry }, createElement(Harness)),
  );
  return opener;
}

beforeEach(() => {
  allowed = new Set();
  storage = createStorageStub();
  openInEditorSpy = vi.fn();
  vi.stubGlobal("window", { localStorage: storage });
  vi.spyOn(shellEnvironment.openInEditor, "run").mockImplementation((_registry, input) => {
    openInEditorSpy(input);
    return Effect.void;
  });
  vi.spyOn(appAtomRegistry, "get").mockImplementation((atom) => {
    const isSecondary = atom === environmentSession.sessionStateAtom(secondary);
    const isPrimary = atom === environmentSession.sessionStateAtom(primary);
    if (!isSecondary && !isPrimary) return AsyncResult.initial() as never;
    const envId = isPrimary ? primary : secondary;
    const session: AuthSessionState = {
      authenticated: true,
      auth: {
        policy: "loopback-browser",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["browser-session-cookie"],
        sessionCookieName: "che_session",
      },
      scopes: allowed.has(envId) ? [AuthOrchestrationOperateScope] : [],
      sessionMethod: "browser-session-cookie",
      expiresAt: "2026-04-05T00:00:00.000Z" as never,
    };
    return AsyncResult.success(session) as never;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("does not use another environment's grant or change preferences when denied", async () => {
  allowed.add(primary);
  const getSpy = vi.spyOn(storage, "getItem");
  const setSpy = vi.spyOn(storage, "setItem");
  const open = renderOpener(secondary, ["vscode"]);
  const result = await open("/work/readme.md");
  assert(result._tag === "Failure");
  const error = Cause.squash(result.cause);
  expect(error).toBeInstanceOf(EnvironmentAuthorizationError);
  expect(error).toMatchObject({ requiredScope: AuthOrchestrationOperateScope });
  expect(openInEditorSpy).not.toHaveBeenCalled();
  expect(getSpy).not.toHaveBeenCalled();
  expect(setSpy).not.toHaveBeenCalled();
});

it.each([
  ["file:///work/read%20me.md", "/work/read me.md", {}],
  ["file:///work/report.txt:12#L5C3", "/work/report.txt:12", { line: 5, column: 3 }],
])(
  "sends a plain exact path for %s to compatible and older servers",
  async (uri, cwd, position) => {
    allowed.add(secondary);
    const open = renderOpener(secondary, ["vscode"]);
    await open(uri);
    expect(openInEditorSpy).toHaveBeenCalledExactlyOnceWith({
      environmentId: secondary,
      input: { cwd, position, editor: "vscode" },
    });
  },
);

it("opens a saved Devin preference", async () => {
  allowed.add(secondary);
  storage.setItem("checode:last-editor", JSON.stringify("devin"));
  const open = renderOpener(secondary, ["devin", "vscode", "file-manager"]);
  expect(await open("/work")).toMatchObject({ _tag: "Success", value: "devin" });
  expect(openInEditorSpy).toHaveBeenCalledExactlyOnceWith({
    environmentId: secondary,
    input: { cwd: "/work", editor: "devin" },
  });
});
