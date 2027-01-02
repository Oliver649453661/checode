import * as NodeEvents from "node:events";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Playwright download mocks perform real file operations.
import * as NodeFSP from "node:fs/promises";
import * as NodeVM from "node:vm";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  type PreviewAutomationLoadError,
  type PreviewAutomationSnapshot,
  type PreviewAutomationStatus,
  PreviewTabId,
  ProviderInstanceId,
  ThreadId,
} from "@cheche/contracts";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type { BrowserContext, Page } from "playwright-core";
import { beforeEach, expect, vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Broker from "../mcp/PreviewAutomationBroker.ts";
import * as DesktopChannel from "./DesktopBrowserChannel.ts";
import * as Manager from "./Manager.ts";
import * as PreviewAgentActivity from "./PreviewAgentActivity.ts";
import * as PreviewBrowser from "./PreviewBrowser.ts";
import * as ServerBrowser from "./ServerBrowser.ts";
import { SessionControl } from "./SessionControl.ts";

vi.mock("./ServerBrowserContexts.ts", () => ({
  presentAsChrome: async () => {},
  ServerBrowserContexts: class {
    private readonly options: { onContextClose?: (c: BrowserContext) => void };
    constructor(options: { onContextClose?: (c: BrowserContext) => void }) {
      this.options = options;
    }
    async contextFor(profileId: string, isolationKey?: string) {
      contextRequests.push({ profileId, isolated: isolationKey !== undefined });
      if (contextFailure) throw contextFailure;
      const context = makeContext(this.options.onContextClose);
      if (pageSetupFailure) {
        const err = pageSetupFailure;
        context.newCDPSession = async () => {
          throw err;
        };
      }
      contexts.push(context);
      return context as unknown as BrowserContext;
    }
    async scratchPage() {
      return encoderPageOverride ?? (makeEncoderPage() as unknown as Page);
    }
    async connectDesktopPage(endpoint: string) {
      const context = makeContext(undefined, desktopPageUrl);
      context.page.viewportSize.mockReturnValue(null);
      const browser = { close: vi.fn(async () => {}) };
      desktopConnections.push({ endpoint, context, browser });
      return { browser, page: context.page as unknown as Page };
    }
    async close() {
      for (const c of contexts) await c.close();
    }
  },
}));

const PNG_HEADER = (() => {
  const h = Buffer.alloc(24);
  h.write("IHDR", 12);
  h.writeUInt32BE(1280, 16);
  h.writeUInt32BE(800, 20);
  return h.toString("base64");
})();
const basicChallenge = {
  requestId: "auth-1",
  frameId: "main",
  resourceType: "Document",
  request: { url: "http://localhost:18914/", method: "GET", headers: {} },
  authChallenge: {
    source: "Server",
    origin: "http://localhost:18914",
    scheme: "basic",
    realm: "test",
  },
};
const certificateError = {
  url: "https://device.local/",
  code: -202,
  description: "ERR_CERT_AUTHORITY_INVALID",
};

function makeSession(viewport: { width: number; height: number }) {
  const events = new NodeEvents.EventEmitter();
  return {
    on: vi.fn((name: string, cb: (...args: unknown[]) => void) => events.on(name, cb)),
    off: (name: string, cb: (...args: unknown[]) => void) => events.off(name, cb),
    emit: (name: string, ...args: unknown[]) => events.emit(name, ...args),
    detach: vi.fn(async () => {}),
    send: vi.fn(async (method: string, input?: unknown): Promise<Record<string, unknown>> => {
      if (method === "Fetch.enable" && initialAuthChallenge)
        events.emit("Fetch.authRequired", initialAuthChallenge);
      if (method === "Page.getNavigationHistory") return { currentIndex: 0, entries: [{}] };
      if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { pageX: 0, pageY: 0 } };
      if (method === "Page.captureScreenshot")
        return { data: (input as { format: string }).format === "png" ? PNG_HEADER : "ZnJhbWU=" };
      if (method === "Runtime.callFunctionOn") return { result: { value: PNG_HEADER } };
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
      if (method === "Page.createIsolatedWorld")
        return {
          executionContextId:
            (
              { "che-preview-viewport": 9, "che-preview-title": 11, "che-preview": 1 } as Record<
                string,
                number
              >
            )[(input as { worldName: string }).worldName] ?? 7,
        };
      if (method === "Runtime.evaluate" && (input as { contextId?: number }).contextId === 11)
        return { result: { type: "undefined" } };
      if (method === "Runtime.evaluate" && (input as { contextId?: number }).contextId === 1)
        return { result: { value: [] } };
      if (
        method === "Input.dispatchKeyEvent" &&
        ["copy", "cut"].includes((input as { commands?: Array<string> }).commands?.[0] ?? "")
      )
        pageCopy = keyCopy;
      if (method === "Runtime.evaluate" && (input as { contextId?: number }).contextId === 7) {
        const v = pageCopy;
        pageCopy = "";
        return { result: { value: v } };
      }
      if (method === "Runtime.evaluate" && (input as { contextId?: number }).contextId === 9)
        return { result: { value: { ...viewport } } };
      return { result: { value: "evaluated" } };
    }),
  };
}

const fileChooserElement = (accept: string) => ({
  getAttribute: async () => accept,
  evaluate: (probe: (e: { ownerDocument: unknown }) => boolean) =>
    Promise.resolve(probe({ ownerDocument: (globalThis as { document?: unknown }).document })),
});

function makeContext(onClose?: (c: BrowserContext) => void, initialUrl = "about:blank") {
  const events = new NodeEvents.EventEmitter();
  const sessions: ReturnType<typeof makeSession>[] = [];
  let url = initialUrl;
  let viewport: ReturnType<Page["viewportSize"]> = { width: 1280, height: 800 };
  const cssViewport = { width: 1920, height: 1080 };
  let closed = false;
  let contextClosed = false;
  const page = {
    on: (n: string, cb: (...args: unknown[]) => void) => events.on(n, cb),
    once: (n: string, cb: (...args: unknown[]) => void) => events.once(n, cb),
    off: (n: string, cb: (...args: unknown[]) => void) => events.off(n, cb),
    emit: (n: string, ...args: unknown[]) => events.emit(n, ...args),
    setDefaultTimeout: vi.fn(),
    setDefaultNavigationTimeout: vi.fn(),
    context: () => context,
    mainFrame: () => page,
    frames: () => [page],
    url: () => url,
    commit: (next: string) => {
      url = next;
    },
    title: vi.fn(async () => "test page"),
    viewportSize: vi.fn(() => viewport),
    setViewportSize: vi.fn(async (s: typeof viewport) => {
      viewport = s;
    }),
    goto: vi.fn(async (next: string, _o?: { timeout?: number; waitUntil?: string }) => {
      const p = initialNavigation;
      initialNavigation = null;
      await p?.();
      url = next;
      events.emit("load");
    }),
    goBack: vi.fn(async () => {}),
    goForward: vi.fn(async () => {}),
    reload: vi.fn(async () => {}),
    emulateMedia: vi.fn(async () => {}),
    waitForLoadState: vi.fn(async (_s?: string, _o?: { timeout?: number }) => {}),
    evaluate: vi.fn(async () => ({
      url,
      title: "test page",
      loading: false,
      visibleText: "delete",
    })),
    ariaSnapshot: vi.fn(async () => '- button "delete" [ref=e1]'),
    locator: vi.fn((): unknown => {
      throw new Error("Unexpected locator action");
    }),
    isClosed: () => closed,
    beforeUnload: "none" as "none" | "listen" | "guard",
    unloadEvents: [] as string[],
    beforeUnloadDialog: null as null | {
      accept: ReturnType<typeof vi.fn>;
      dismiss: ReturnType<typeof vi.fn>;
    },
    unloadGate: null as PromiseWithResolvers<void> | null,
    pagehideBinding: null as (() => void) | null,
    pagehideWatched: Promise.withResolvers<void>(),
    close: vi.fn(async (opts?: { runBeforeUnload?: boolean }) => {
      if (closed) return;
      const finish = () => {
        if (closed) return;
        page.unloadEvents.push("pagehide");
        page.pagehideBinding?.();
        page.unloadEvents.push("visibilitychange");
        closed = true;
        events.emit("close");
      };
      if (!opts?.runBeforeUnload || page.beforeUnload === "none") return finish();
      page.unloadEvents.push("beforeunload");
      if (page.beforeUnload === "listen")
        return page.unloadGate ? void page.unloadGate.promise.then(finish) : finish();
      const dialog = {
        type: () => "beforeunload",
        message: () => "",
        defaultValue: () => "",
        accept: vi.fn(async () => finish()),
        dismiss: vi.fn(async () => {}),
      };
      page.beforeUnloadDialog = dialog;
      events.emit("dialog", dialog);
    }),
  };
  const context = {
    page,
    sessions,
    cssViewport,
    newPage: async () => page as unknown as Page,
    grantPermissions: vi.fn(async () => {}),
    newCDPSession: async () => {
      const session = makeSession(cssViewport);
      const send = session.send.getMockImplementation()!;
      session.send.mockImplementation(async (method, input) => {
        const binding = (input as { expression?: string } | undefined)?.expression?.match(
          /pagehide", \(\) => (\w+)\(/,
        )?.[1];
        if (method !== "Runtime.evaluate" || !binding) return send(method, input);
        page.pagehideBinding = () => session.emit("Runtime.bindingCalled", { name: binding });
        page.pagehideWatched.resolve();
        return { result: { type: "undefined" } };
      });
      sessions.push(session);
      return session;
    },
    closing: Promise.withResolvers<void>(),
    close: vi.fn(async () => {
      if (contextClosed) return;
      contextClosed = true;
      context.closing.resolve();
      await page.close();
      onClose?.(context as unknown as BrowserContext);
    }),
  };
  return context;
}

function makeEncoderPage() {
  let painted = "";
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({
      drawImage: (b: { pixels: string }) => {
        painted = b.pixels;
      },
      fillRect() {},
    }),
    captureStream: (fr?: number) => ({
      frameRate: fr,
      getTracks: () => [],
      getVideoTracks: () => [{ requestFrame() {} }],
    }),
  };
  const video = {
    play: async () => {},
    pause() {},
    requestVideoFrameCallback: (cb: () => void) => queueMicrotask(cb),
  };
  class FakeMediaRecorder {
    static isTypeSupported = (t: string) => t === "video/webm";
    mimeType = "video/webm";
    state = "inactive";
    onstart: (() => void) | null = null;
    onstop: (() => void) | null = null;
    ondataavailable: ((e: { data: Blob }) => void) | null = null;
    readonly stream: { getVideoTracks: () => Array<{ requestFrame: () => void }> };
    constructor(stream: { getVideoTracks: () => Array<{ requestFrame: () => void }> }) {
      this.stream = stream;
    }
    start() {
      this.state = "recording";
      this.onstart?.();
    }
    stop() {
      this.state = "inactive";
      this.ondataavailable?.({ data: new Blob([painted]) });
      this.onstop?.();
    }
  }
  const sandbox: Record<string, unknown> = {
    document: { createElement: (tag: string) => (tag === "video" ? video : canvas) },
    Path2D: function Path2D() {},
    MediaRecorder: FakeMediaRecorder,
    createImageBitmap: async (b: Blob) => ({
      width: 1280,
      height: 800,
      pixels: await b.text(),
      close() {},
    }),
    atob,
    btoa,
    Blob,
    performance,
    setInterval,
    clearInterval,
  };
  sandbox.window = sandbox;
  const vmCtx = NodeVM.createContext(sandbox);
  return {
    ...makeContext().page,
    evaluate: vi.fn(async (s: string | ((a: unknown) => unknown), a?: unknown) =>
      typeof s === "string"
        ? NodeVM.runInContext(s, vmCtx)
        : NodeVM.runInContext(`(${s.toString()})`, vmCtx)(a),
    ),
  };
}

const contexts: ReturnType<typeof makeContext>[] = [];
let encoderPageOverride: Page | undefined;
const contextRequests: Array<{ profileId: string; isolated: boolean }> = [];
let pageCopy = "";
let keyCopy = "";
let contextFailure: Error | null = null;
let pageSetupFailure: Error | null = null;
let initialNavigation: (() => Promise<void>) | null = null;
let initialAuthChallenge: typeof basicChallenge | null = null;
let desktopRendersNext = false;
let desktopPageUrl = "about:blank";
const desktopDetaches = new NodeEvents.EventEmitter();
const desktopTabs = new Set<string>();
const shownDesktopTabs = new Set<string>();
const releasedDesktopTabs: Array<string> = [];
const desktopLoadFailures = new Map<string, PreviewAutomationLoadError>();
const desktopConnections: Array<{
  endpoint: string;
  context: ReturnType<typeof makeContext>;
  browser: { close: ReturnType<typeof vi.fn> };
}> = [];
const desktopRenders = (tabId: string) => {
  if (desktopRendersNext) {
    desktopRendersNext = false;
    desktopTabs.add(tabId);
  }
  return desktopTabs.has(tabId);
};
const testThread = {
  threadId: ThreadId.make("browser-test-thread"),
  providerSessionId: "agent-a",
  providerInstanceId: ProviderInstanceId.make("codex"),
};
const scope = {
  environmentId: EnvironmentId.make("browser-test-environment"),
  thread: testThread,
  client: undefined,
  requestNamespace: "browser-test",
  capabilities: new Set(["preview"] as const),
  issuedAt: 1,
};
const asSession = (providerSessionId: string) => ({
  ...scope,
  thread: { ...testThread, providerSessionId },
});
const viewerInput = (tabId: string, canOperate: boolean) => ({
  threadId: scope.thread.threadId,
  tabId,
  canOperate,
  maxWidth: 1280,
  maxHeight: 800,
  quality: 70,
});

const dependencies = Layer.mergeAll(
  Broker.layer,
  Manager.layer,
  Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(scope.environmentId),
    getDescriptor: Effect.die("unused"),
  }),
  PreviewBrowser.layer.pipe(
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((r) =>
          Effect.succeed(HttpClientResponse.fromWeb(r, new Response("not found", { status: 404 }))),
        ),
      ),
    ),
  ),
  Layer.succeed(DesktopChannel.DesktopBrowserChannel, {
    available: true,
    awaitAttached: (k) => Effect.sync(() => desktopRenders(k.tabId)),
    detached: Stream.callback<{ threadId: string; tabId: string }>((q) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const fn = (k: { threadId: string; tabId: string }) => Queue.offerUnsafe(q, k);
          desktopDetaches.on("detach", fn);
          return fn;
        }),
        (fn) => Effect.sync(() => desktopDetaches.off("detach", fn)),
      ),
    ),
    attached: Stream.callback<{ threadId: string; tabId: string }>((q) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const fn = (k: { threadId: string; tabId: string }) => Queue.offerUnsafe(q, k);
          desktopDetaches.on("attach", fn);
          return fn;
        }),
        (fn) => Effect.sync(() => desktopDetaches.off("attach", fn)),
      ),
    ),
    isAttached: (k) => Effect.sync(() => desktopRenders(k.tabId)),
    isShown: (k) => shownDesktopTabs.has(k.tabId),
    awaitShown: (k, timeout) =>
      shownDesktopTabs.has(k.tabId)
        ? Effect.succeed(true)
        : Effect.sleep(timeout).pipe(Effect.as(false)),
    loadFailure: (k) => desktopLoadFailures.get(k.tabId),
    endpoint: (k) =>
      Effect.acquireRelease(Effect.succeed(`ws://desktop/${k.tabId}`), () =>
        Effect.sync(() => {
          releasedDesktopTabs.push(k.tabId);
          desktopDetaches.emit("release", k.tabId);
        }),
      ),
    pointer: () => Effect.void,
    viewerSize: () => Effect.void,
    turn: () => Effect.void,
  }),
  PreviewAgentActivity.layer,
).pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "che-server-browser-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layer = ServerBrowser.layer.pipe(Layer.provideMerge(dependencies));
const ready = Effect.gen(function* () {
  const browser = yield* ServerBrowser.ServerBrowser;
  const broker = yield* Broker.PreviewAutomationBroker;
  yield* Effect.yieldNow;
  const opened = yield* broker.invoke<PreviewAutomationStatus>({
    scope,
    operation: "open",
    input: { reuseExistingTab: false, show: false },
  });
  return { browser, broker, tabId: PreviewTabId.make(opened.tabId!) };
});

beforeEach(() => {
  contexts.length = 0;
  encoderPageOverride = undefined;
  contextRequests.length = 0;
  contextFailure = null;
  pageSetupFailure = null;
  initialNavigation = null;
  initialAuthChallenge = null;
  pageCopy = "";
  keyCopy = "";
  desktopTabs.clear();
  shownDesktopTabs.clear();
  desktopLoadFailures.clear();
  desktopRendersNext = false;
  desktopPageUrl = "about:blank";
  releasedDesktopTabs.length = 0;
  desktopConnections.length = 0;
});

it.effect("handles navigation timeouts, committed slow loads, and headless marking", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      initialNavigation = async () => {
        throw Object.assign(new Error("page.goto: Timeout 15000ms exceeded."), {
          name: "TimeoutError",
        });
      };
      expect(
        yield* broker
          .invoke<PreviewAutomationStatus>({
            scope,
            operation: "open",
            input: { url: "http://localhost:1337/", reuseExistingTab: false, show: false },
          })
          .pipe(Effect.flip),
      ).toMatchObject({ _tag: "PreviewAutomationTimeoutError", timeoutMs: 15_000 });
      expect(
        (yield* manager.list({ threadId: scope.thread.threadId })).sessions.map((s) => s.tabId),
      ).toEqual([tabId]);

      const page = contexts[0]!.page;
      const timedOut = (m: string, t?: number) =>
        Object.assign(new Error(`${m}: Timeout ${t}ms exceeded.`), { name: "TimeoutError" });
      page.goto.mockImplementationOnce(async (next, o) => {
        page.commit(next);
        page.emit("request", {
          url: () => next,
          isNavigationRequest: () => true,
          frame: () => page,
        });
        if (o?.waitUntil === "load") throw timedOut("page.goto", o.timeout);
      });
      page.waitForLoadState.mockImplementationOnce(async (_s, o) => {
        throw timedOut("page.waitForLoadState", o?.timeout);
      });
      expect(
        yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "navigate",
          input: { url: "http://localhost:5173/heavy", timeoutMs: 4_000 },
        }),
      ).toMatchObject({ url: "http://localhost:5173/heavy", loading: true });

      desktopRendersNext = true;
      const desktopTab = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      const sessions = (yield* manager.list({ threadId: scope.thread.threadId })).sessions;
      expect([
        sessions.find((s) => s.tabId === tabId)?.headless,
        sessions.find((s) => s.tabId === desktopTab.tabId)?.headless,
      ]).toEqual([true, undefined]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("marks tabs headless without desktop channel and keeps controller-only stopLoading", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      expect(
        (yield* (yield* Manager.PreviewManager).list({ threadId: scope.thread.threadId }))
          .sessions[0]?.headless,
      ).toBe(true);
      expect(
        (yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        })).profileWarning,
      ).toBeUndefined();
    }),
  ).pipe(
    Effect.provide(
      ServerBrowser.layer.pipe(
        Layer.provide(DesktopChannel.layer),
        Layer.provideMerge(dependencies),
      ),
    ),
  ),
);

it.effect("saves large and final-frame recordings while cleaning staged files", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const fs = yield* FileSystem.FileSystem;
      const bytes = 8 * 1024 * 1024;
      const payload = Buffer.alloc(bytes, 0x5a);
      let stagedPath: string | undefined;
      const dl = Promise.withResolvers<{ saveAs: (p: string) => Promise<void> }>();
      const sandbox = NodeVM.createContext({
        __cheRecorder: {
          frame: async () => true,
          stop: async () => ({ mimeType: "video/webm", count: 1, bytes }),
          chunk: async () => {
            throw new Error("base64");
          },
          download: () =>
            dl.resolve({
              saveAs: async (p) => {
                stagedPath = p;
                await NodeFSP.writeFile(p, payload);
              },
            }),
        },
      });
      encoderPageOverride = {
        ...makeContext().page,
        evaluate: async (s: string | ((a: unknown) => unknown), a?: unknown) =>
          typeof s === "function"
            ? NodeVM.runInContext(`(${s.toString()})`, sandbox)(a)
            : undefined,
        waitForEvent: () => dl.promise,
      } as unknown as Page;
      yield* broker.invoke({ scope, tabId, operation: "recordingStart", input: {} });
      const artifact = yield* broker.invoke<{ path: string; sizeBytes: number }>({
        scope,
        tabId,
        operation: "recordingStop",
        input: {},
      });
      expect([
        artifact.sizeBytes,
        Buffer.from(yield* fs.readFile(artifact.path)).equals(payload),
        yield* fs.exists(stagedPath!),
      ]).toEqual([bytes, true, false]);

      encoderPageOverride = undefined;
      yield* broker.invoke({ scope, tabId, operation: "recordingStart", input: {} });
      const cdp = contexts[0]!.sessions[0]!;
      const send = cdp.send.getMockImplementation()!;
      cdp.send.mockImplementation((m, i) =>
        m === "Page.captureScreenshot"
          ? Promise.resolve({ data: Buffer.from("final frame").toString("base64") })
          : send(m, i),
      );
      expect(
        yield* fs.readFileString(
          (yield* broker.invoke<{ path: string }>({
            scope,
            tabId,
            operation: "recordingStop",
            input: {},
          })).path,
        ),
      ).toBe("final frame");
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "enforces agent ownership, human/read-only viewer control, takeover ref revocation, and unclaimed close protection",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, broker, tabId } = yield* ready;
        const manager = yield* Manager.PreviewManager;
        expect(
          yield* broker
            .invoke<PreviewAutomationStatus>({
              scope: asSession("agent-b"),
              tabId,
              operation: "navigate",
              input: { url: "http://localhost:5173/foreign" },
            })
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "agentMismatch" });
        expect(
          yield* broker
            .invoke<string>({
              scope: asSession("agent-b"),
              tabId,
              operation: "evaluate",
              input: { expression: "read()" },
            })
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "agentMismatch" });
        const snap = yield* broker.invoke<PreviewAutomationSnapshot>({
          scope,
          tabId,
          operation: "snapshot",
          input: {},
        });
        const ref = /\[ref=([^\]]+)\]/.exec(String(snap.accessibilityTree))![1]!;

        const watcher = yield* browser.attachViewer(viewerInput(tabId, false));
        const page = contexts[0]!.page;
        page.setViewportSize.mockClear();
        const wCdp = contexts[0]!.sessions.at(-1)!;
        wCdp.send.mockClear();
        for (const msg of [
          { type: "takeControl" },
          { type: "key", action: "down", key: "a", text: "a" },
          { type: "resize", width: 390, height: 844 },
        ])
          yield* watcher.input(msg);
        expect(page.setViewportSize).not.toHaveBeenCalled();
        expect(wCdp.send.mock.calls.some(([m]) => m.startsWith("Input."))).toBe(false);

        const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
        yield* viewer.input({ type: "takeControl" });
        expect(
          yield* broker
            .invoke<string>({
              scope,
              tabId,
              operation: "evaluate",
              input: { expression: "blocked()" },
            })
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "humanControl" });
        yield* viewer.input({ type: "text", text: "typed" });
        yield* viewer.input({ type: "releaseControl" });
        expect(
          yield* broker
            .invoke<PreviewAutomationStatus>({
              scope,
              tabId,
              operation: "click",
              input: { locator: `aria-ref=${ref}` },
            })
            .pipe(Effect.flip),
        ).toMatchObject({ _tag: "PreviewAutomationInvalidSelectorError" });

        yield* broker.invoke({
          scope,
          operation: "open",
          input: { reuseExistingTab: false, show: false },
        });
        expect(
          yield* broker
            .invoke<string>({ scope, operation: "evaluate", input: { expression: "ambiguous()" } })
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "tabRequired" });
        const unclaimed = yield* manager.open({
          threadId: scope.thread.threadId,
          runtime: "server",
        });
        expect(
          yield* broker
            .invoke<void>({
              scope,
              tabId: PreviewTabId.make(unclaimed.tabId),
              operation: "close",
              input: {},
            })
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "unclaimedTab" });
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect(
  "drops duplicate screencast frames, protects paused idle tabs, and releases on detach",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
        yield* Effect.addFinalizer(() => Effect.sync(() => now.mockRestore()));
        const { browser, broker, tabId } = yield* ready;
        const vScope = yield* Scope.fork(yield* Effect.scope);
        const viewer = yield* browser
          .attachViewer(viewerInput(tabId, false))
          .pipe(Scope.provide(vScope));
        const cdp = contexts[0]!.sessions.at(-1)!;
        yield* Stream.fromQueue(viewer.output).pipe(
          Stream.filter((i) => i._tag === "frame"),
          Stream.runHead,
        );
        yield* Queue.clear(viewer.output);
        cdp.send.mockClear();
        const frameA = Buffer.from("frame-A").toString("base64");
        const frameB = Buffer.from("frame-B").toString("base64");
        cdp.emit("Page.screencastFrame", { data: frameA, sessionId: 1, metadata: {} });
        cdp.emit("Page.screencastFrame", { data: frameA, sessionId: 2, metadata: {} });
        cdp.emit("Page.screencastFrame", { data: frameB, sessionId: 3, metadata: {} });
        const frames = (yield* Queue.takeAll(viewer.output)).filter((i) => i._tag === "frame");
        expect(frames.map((f) => f.data.toString())).toEqual(["frame-A", "frame-B"]);

        yield* viewer.setPaused(true);
        cdp.emit("Page.screencastFrame", {
          data: Buffer.from("paused").toString("base64"),
          sessionId: 4,
          metadata: {},
        });
        expect((yield* Queue.clear(viewer.output)).filter((i) => i._tag === "frame")).toEqual([]);
        now.mockReturnValue(31 * 60 * 1000 + 1_000);
        yield* TestClock.adjust("2 minutes");
        expect(
          (yield* broker.invoke<PreviewAutomationStatus>({
            scope,
            tabId,
            operation: "status",
            input: {},
          })).available,
        ).toBe(true);
        yield* Scope.close(vScope, Exit.void);
        now.mockReturnValue(62 * 60 * 1000 + 1_000);
        yield* TestClock.adjust("2 minutes");
        expect(
          yield* browser.attachViewer(viewerInput(tabId, false)).pipe(Effect.flip),
        ).toMatchObject({ _tag: "ServerBrowserTabNotFoundError" });
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect.each([
  { kind: "viewer", late: true },
  { kind: "recording", late: false },
] as const)("a $kind stalled stop does not block snapshots (late=$late)", ({ kind, late }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker, tabId } = yield* ready;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
      const vScope = yield* Scope.fork(yield* Effect.scope);
      const encoder = makeEncoderPage();
      if (kind === "viewer")
        yield* browser.attachViewer(viewerInput(tabId, false)).pipe(Scope.provide(vScope));
      else {
        encoderPageOverride = encoder as unknown as Page;
        yield* broker.invoke({ scope, tabId, operation: "recordingStart", input: {} });
        encoderPageOverride = undefined;
      }
      const session = contexts[0]!.sessions.at(-1)!;
      const stalled = Promise.withResolvers<Record<string, unknown>>();
      yield* Effect.addFinalizer(() => Effect.sync(() => stalled.resolve({})));
      const stops = yield* Queue.unbounded<void>();
      const resumes = yield* Queue.unbounded<void>();
      const send = session.send.getMockImplementation()!;
      let stalling = true;
      session.send.mockImplementation((m, i) => {
        if (m === "Page.stopScreencast" && stalling) {
          stalling = false;
          Queue.offerUnsafe(stops, undefined);
          return stalled.promise;
        }
        if (m === "Page.startScreencast") Queue.offerUnsafe(resumes, undefined);
        return send(m, i);
      });
      const snap = broker.invoke<PreviewAutomationSnapshot>({
        scope,
        tabId,
        operation: "snapshot",
        input: {},
      });
      const first = yield* snap.pipe(Effect.forkScoped);
      yield* Queue.take(stops);
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(2_000));
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(2_000));
      expect((yield* Fiber.join(first)).accessibilityTree).toEqual(expect.any(String));
      if (late) {
        stalled.resolve({});
        yield* Queue.take(resumes);
        expect((yield* snap).accessibilityTree).toEqual(expect.any(String));
        return;
      }
      encoder.evaluate.mockResolvedValue({ mimeType: null, count: 0, bytes: 0 });
      session.detach.mockImplementation(() => stalled.promise.then(() => {}));
      encoder.close.mockImplementation(() => stalled.promise.then(() => {}));
      const origAgent = SessionControl.prototype.agent;
      const started = yield* Queue.unbounded<void>();
      using _s = vi.spyOn(SessionControl.prototype, "agent").mockImplementation(function <A>(
        this: SessionControl,
        id: string,
        run: () => Promise<A>,
        d?: number,
      ) {
        return origAgent.call(this, id, () => (Queue.offerUnsafe(started, undefined), run()), d);
      });
      const stopping = yield* broker
        .invoke<{ path: string; sizeBytes: number }>({
          scope,
          tabId,
          operation: "recordingStop",
          input: {},
        })
        .pipe(Effect.flip, Effect.forkScoped);
      yield* Queue.take(started);
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(2_000));
      const queued = yield* snap.pipe(Effect.forkScoped);
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(2_000));
      expect(yield* Fiber.join(stopping)).toMatchObject({
        _tag: "PreviewAutomationExecutionError",
      });
      expect((yield* Fiber.join(queued)).accessibilityTree).toEqual(expect.any(String));
      stalled.resolve({});
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "handles dialogs, stable dialogId, HTTP Basic auth challenges, and beforeunload guards",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, broker, tabId } = yield* ready;
        const page = contexts[0]!.page;
        const session = contexts[0]!.sessions[0]!;
        const openDialog = (type: string) => ({
          type: () => type,
          message: () => "Prompt",
          defaultValue: () => "v",
          accept: vi.fn(async () => {}),
          dismiss: vi.fn(async () => {}),
        });
        page.emit("dialog", openDialog("prompt"));
        const readId = Effect.fnUntraced(function* () {
          const s = yield* Scope.fork(yield* Effect.scope);
          const v = yield* browser.attachViewer(viewerInput(tabId, false)).pipe(Scope.provide(s));
          const c = yield* Stream.fromQueue(v.output).pipe(
            Stream.filter((i) => i._tag === "control"),
            Stream.runHead,
          );
          yield* Scope.close(s, Exit.void);
          return Option.isSome(c) ? c.value.dialog?.dialogId : undefined;
        });
        const d1 = yield* readId();
        expect(yield* readId()).toBe(d1);
        yield* broker.invoke({ scope, tabId, operation: "dialog", input: { accept: false } });
        page.emit("dialog", openDialog("prompt"));
        expect(yield* readId()).not.toBe(d1);
        yield* broker.invoke({ scope, tabId, operation: "dialog", input: { accept: true } });

        const signedIn = Promise.withResolvers<void>();
        yield* Effect.addFinalizer(() => Effect.sync(() => signedIn.resolve()));
        page.goto.mockImplementationOnce(async () => {
          session.emit("Fetch.authRequired", basicChallenge);
          await signedIn.promise;
        });
        yield* broker.invoke({
          scope,
          tabId,
          operation: "navigate",
          input: { url: "http://localhost:18914/" },
        });
        const pending = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });
        const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
        yield* viewer.input({ type: "takeControl" });
        yield* viewer.input({ type: "dialog", accept: false, authChallengeId: "stale" });
        expect(session.send).not.toHaveBeenCalledWith("Fetch.continueWithAuth", expect.anything());
        yield* viewer.input({
          type: "dialog",
          accept: true,
          authChallengeId: pending.dialog?.authChallengeId,
          username: "u",
          password: "p",
        });
        expect(session.send).toHaveBeenCalledWith("Fetch.continueWithAuth", {
          requestId: "auth-1",
          authChallengeResponse: { response: "ProvideCredentials", username: "u", password: "p" },
        });

        yield* viewer.input({ type: "releaseControl" });
        page.beforeUnload = "guard";
        yield* broker.invoke({ scope, tabId, operation: "close", input: {} });
        expect([page.beforeUnloadDialog?.accept.mock.calls.length, page.isClosed()]).toEqual([
          1,
          true,
        ]);
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect(
  "isolates clipboard, downloads, file chooser, data: URL redaction, HTTP auth notices, and cookie policy",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, broker, tabId } = yield* ready;
        const page = contexts[0]!.page;
        const fs = yield* FileSystem.FileSystem;
        const watcher = yield* browser.attachViewer(viewerInput(tabId, false));
        const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
        yield* viewer.input({ type: "takeControl" });
        const clipboard = (q: typeof viewer.output) =>
          Queue.clear(q).pipe(Effect.map((items) => items.filter((i) => i._tag === "clipboard")));
        keyCopy = "copied";
        yield* viewer.input({ type: "key", action: "down", key: "c", code: "KeyC", modifiers: 4 });
        expect(yield* clipboard(viewer.output)).toEqual([{ _tag: "clipboard", text: "copied" }]);
        expect(yield* clipboard(watcher.output)).toEqual([]);

        const orig = `${yield* fs.makeTempDirectoryScoped()}/dl`;
        yield* fs.writeFileString(orig, "a,b");
        page.emit("download", {
          failure: async () => null,
          delete: async () => NodeFSP.rm(orig),
          saveAs: (p: string) => NodeFSP.copyFile(orig, p),
          suggestedFilename: () => "report.csv",
          url: () => "data:text/csv,secret",
        });
        let offered = yield* Queue.take(viewer.output);
        while (offered._tag !== "download") offered = yield* Queue.take(viewer.output);
        expect(
          Option.isNone(
            yield* browser.openDownload({
              threadId: scope.thread.threadId,
              tabId,
              downloadId: "guess",
            }),
          ),
        ).toBe(true);
        expect(
          Option.getOrThrow(
            yield* browser.openDownload({
              threadId: scope.thread.threadId,
              tabId,
              downloadId: offered.id,
            }),
          ).fileName,
        ).toBe("report.csv");
        expect(
          (yield* broker.invoke<PreviewAutomationStatus>({
            scope,
            tabId,
            operation: "status",
            input: {},
          })).downloads,
        ).toEqual([expect.objectContaining({ fileName: "report.csv", url: "data:text/csv,…" })]);

        const setFiles = vi.fn(async (_f: unknown) => {});
        page.emit("filechooser", {
          isMultiple: () => false,
          element: () => fileChooserElement(".csv"),
          setFiles,
        });
        let fc = yield* Queue.take(viewer.output);
        while (fc._tag !== "fileChooser") fc = yield* Queue.take(viewer.output);
        expect(
          yield* browser.answerFileChooser({
            threadId: scope.thread.threadId,
            tabId,
            chooserId: "other",
            files: [],
          }),
        ).toBe(false);
        expect(
          yield* browser.answerFileChooser({
            threadId: scope.thread.threadId,
            tabId,
            chooserId: fc.id,
            files: [{ name: "a.csv", mimeType: "text/csv", buffer: Buffer.from("a") }],
          }),
        ).toBe(true);

        yield* Effect.promise(() => page.goto("data:text/html,<p>SECRET-KEY</p>"));
        const dataStatus = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });
        expect([dataStatus.url, JSON.stringify(dataStatus).includes("SECRET-KEY")]).toEqual([
          "data:text/html,…",
          false,
        ]);

        const req = {
          isNavigationRequest: () => true,
          url: () => "https://example.test/private",
          frame: () => page,
          method: () => "GET",
        };
        page.emit("request", req);
        page.emit("response", { request: () => req, url: req.url, status: () => 403 });
        page.commit(req.url());
        page.emit("load");
        expect(
          yield* broker.invoke<PreviewAutomationStatus>({
            scope,
            tabId,
            operation: "status",
            input: {},
          }),
        ).toMatchObject({ httpStatus: 403, authNotice: { kind: "http-auth-error" } });
        expect(() =>
          page.emit("request", {
            url: () => "https://example.test/early",
            method: () => "GET",
            isNavigationRequest: () => true,
            frame: () => {
              throw new Error("unavailable");
            },
          }),
        ).not.toThrow();
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("blocks agent cookies by host policy and clears previous downloads on restart", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      expect(
        (yield* broker
          .invoke<string>({
            scope,
            tabId,
            operation: "evaluate",
            input: { expression: "document.cookie" },
          })
          .pipe(Effect.flip)).message,
      ).toContain("disabled by the host policy");
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const prevDl = path.join(stateDir, "server-browser", "downloads", "prev");
      const profile = path.join(stateDir, "server-browser", "profiles", "default");
      yield* fs.makeDirectory(prevDl, { recursive: true });
      yield* fs.makeDirectory(profile, { recursive: true });
      yield* fs.writeFileString(path.join(prevDl, "r.csv"), "a");
      yield* fs.writeFileString(path.join(profile, "Preferences"), "{}");
      yield* Layer.build(Layer.fresh(ServerBrowser.layer));
      expect([
        yield* fs.exists(prevDl),
        yield* fs.readFileString(path.join(profile, "Preferences")),
      ]).toEqual([false, "{}"]);
    }),
  ).pipe(
    Effect.provide(
      ServerBrowser.layer.pipe(
        Layer.provideMerge(dependencies),
        Layer.provide(
          Layer.succeed(ServerBrowser.ServerBrowserPolicy, () => ({ agentCookieAccess: false })),
        ),
      ),
    ),
  ),
);

it.effect(
  "persists host default profile, releases capacity on failed launches, and reclaims idle desktop tabs",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const browser = yield* ServerBrowser.ServerBrowser;
          const report = yield* browser.profileReporter;
          yield* report({
            profiles: [{ id: "work", name: "Work", kind: "persistent" }],
            defaultProfileId: "default",
          });
          yield* browser.setDefaultProfile("work");
          yield* report({ profiles: [], defaultProfileId: "incognito" });
        }).pipe(Effect.scoped, Effect.provide(Layer.fresh(ServerBrowser.layer)));
        yield* Effect.gen(function* () {
          const { browser, broker } = yield* ready;
          expect(contextRequests[0]).toEqual({ profileId: "work", isolated: false });
          expect(browser.hostDefaultProfile).toMatchObject({ id: "work", name: "Work" });
          yield* browser.setDefaultProfile(null);
          const manager = yield* Manager.PreviewManager;
          const open = broker.invoke<PreviewAutomationStatus>({
            scope,
            operation: "open",
            input: { reuseExistingTab: false, show: false },
          });
          for (let i = 1; i < 7; i++) yield* open;
          contextFailure = new Error("launch failed");
          expect((yield* open.pipe(Effect.result))._tag).toBe("Failure");
          contextFailure = null;
          pageSetupFailure = new Error("closed");
          expect((yield* open.pipe(Effect.result))._tag).toBe("Failure");
          pageSetupFailure = null;
          expect(contexts.at(-1)!.close).toHaveBeenCalled();
          expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toHaveLength(
            7,
          );
          expect((yield* open).available).toBe(true);
          expect(yield* open.pipe(Effect.flip)).toMatchObject({ reason: "tabLimit" });
        }).pipe(Effect.scoped, Effect.provide(Layer.fresh(ServerBrowser.layer)));
      }),
    ).pipe(Effect.provide(dependencies)),
);

it.effect(
  "reports load errors safely, redacts desktop URL credentials, and preserves popup appearance",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, broker, tabId } = yield* ready;
        const manager = yield* Manager.PreviewManager;
        const page = contexts[0]!.page;
        const req = {
          url: () => certificateError.url,
          method: () => "GET",
          isNavigationRequest: () => true,
          frame: () => page,
          failure: () => ({ errorText: "net::ERR_CERT_AUTHORITY_INVALID" }),
        };
        page.emit("request", req);
        page.emit("requestfailed", req);
        page.url = () => "chrome-error://chromewebdata/";
        expect(
          yield* broker.invoke<PreviewAutomationStatus>({
            scope,
            tabId,
            operation: "status",
            input: {},
          }),
        ).toMatchObject({ url: certificateError.url, loadError: certificateError });
        page.emit("request", { ...req, url: () => "https://device.local/login" });
        expect(
          yield* broker.invoke<PreviewAutomationStatus>({
            scope,
            tabId,
            operation: "status",
            input: {},
          }),
        ).not.toHaveProperty("loadError");

        const channel = yield* DesktopChannel.DesktopBrowserChannel;
        desktopRendersNext = true;
        desktopPageUrl = "chrome-error://chromewebdata/";
        using _f = vi.spyOn(channel, "loadFailure").mockReturnValue({
          ...certificateError,
          url: "https://user:secret@device.local/?token=private#frag",
        });
        const err = yield* broker
          .invoke<PreviewAutomationStatus>({
            scope,
            operation: "open",
            input: {
              url: "https://user:secret@device.local/?token=private#frag",
              reuseExistingTab: false,
              open: false,
            },
          })
          .pipe(Effect.flip);
        expect(JSON.stringify(err)).not.toMatch(/secret|private|frag/);

        const popupOpener = yield* manager.open({
          threadId: scope.thread.threadId,
          runtime: "server",
          colorScheme: "dark",
        });
        yield* browser.attachViewer(viewerInput(popupOpener.tabId, true));
        const events = yield* manager.subscribeEvents;
        contexts.at(-1)!.page.emit("popup", makeContext().page);
        let ev = yield* PubSub.take(events);
        while (ev.type !== "opened") ev = yield* PubSub.take(events);
        expect([ev.snapshot.colorScheme, ev.snapshot.openerTabId]).toEqual([
          "dark",
          popupOpener.tabId,
        ]);
      }),
    ).pipe(Effect.provide(layer)),
);
