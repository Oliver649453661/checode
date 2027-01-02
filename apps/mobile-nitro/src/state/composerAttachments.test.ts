import { AuthOrchestrationOperateScope, EnvironmentId } from "@cheche/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const { registry, phaseAtom, configAtom, runAttachmentUploadCycle } = vi.hoisted(() => ({
  registry: { current: undefined as unknown },
  phaseAtom: { current: undefined as unknown },
  configAtom: { current: undefined as unknown },
  runAttachmentUploadCycle: vi.fn(),
}));

vi.mock("app-cheuikit", () => ({ CheUIKit: vi.fn() }));
vi.mock("./preferences.ts", () => ({
  readPreferences: () => ({ resizeImageAttachments: true }),
}));
vi.mock("../platform/native.ts", () => ({
  randomUUID: () => "id",
  chePlatform: () => ({
    writeCacheFile: async () => {},
    removeCacheFiles: async () => {},
  }),
}));
vi.mock("../ui/uikit.ts", () => ({ showAlert: async () => {} }));
vi.mock("../i18n/messages.ts", () => ({ m: String }));
vi.mock("../connection/runtime.ts", () => ({ connectionAtomRuntime: {} }));
vi.mock("./assets.ts", () => ({ assetEnvironment: {} }));
vi.mock("./registry.ts", () => ({
  get appAtomRegistry() {
    return registry.current;
  },
}));
vi.mock("./environments.ts", () => ({
  environmentPresentations: { connectionPhaseAtom: () => phaseAtom.current },
}));
vi.mock("./server.ts", () => ({
  environmentSession: {
    sessionStateAtom: () => Atom.make({ scopes: [AuthOrchestrationOperateScope] }),
    preparedConnectionValueAtom: () => Atom.make(Option.some({ httpBaseUrl: "http://host" })),
  },
  readEnvironmentScope: () => true,
  serverEnvironment: { configValueAtom: () => configAtom.current },
  sessionHasScope: () => true,
}));
vi.mock("@cheche/client-runtime/state/attachments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cheche/client-runtime/state/attachments")>()),
  createAttachmentEnvironmentAtoms: () => ({}),
  runAttachmentUploadCycle,
}));

it("uploads a picked attachment once, after its environment has reconnected", async () => {
  const phase = Atom.make<"reconnecting" | "connected">("reconnecting").pipe(Atom.keepAlive);
  const serverConfig = { environment: { capabilities: {} } };
  const config = Atom.make<typeof serverConfig | null>(serverConfig).pipe(Atom.keepAlive);
  const atoms = AtomRegistry.make();
  registry.current = atoms;
  phaseAtom.current = phase;
  configAtom.current = config;
  runAttachmentUploadCycle.mockReturnValue(
    Effect.succeed({ status: "uploaded", attachmentId: "uploaded" }),
  );
  const { restoreDraftAttachments } = await import("./composerAttachments.ts");

  // Android drops the socket while a system picker covers the app; the pick lands before it is back.
  restoreDraftAttachments("draft", EnvironmentId.make("env"), [
    {
      id: "attachment",
      kind: "image",
      path: "composer-attachments/photo.png",
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 1,
      width: 1,
      height: 1,
      thumbnailPath: "",
    },
  ]);
  expect(runAttachmentUploadCycle).not.toHaveBeenCalled();

  atoms.set(phase, "connected");
  expect(runAttachmentUploadCycle).toHaveBeenCalledTimes(1);

  atoms.set(phase, "reconnecting");
  atoms.set(config, null);
  atoms.set(phase, "connected");
  atoms.set(config, serverConfig);
  expect(runAttachmentUploadCycle).toHaveBeenCalledTimes(1);
});

it("discards a late attachment import when a queued edit is canceled and reopened", async () => {
  const phase = Atom.make<"reconnecting" | "connected">("reconnecting").pipe(Atom.keepAlive);
  const serverConfig = {
    environment: { capabilities: { fileAttachments: { maxUploadBytes: 1024 } } },
  };
  const config = Atom.make<typeof serverConfig | null>(serverConfig).pipe(Atom.keepAlive);
  const atoms = AtomRegistry.make();
  registry.current = atoms;
  phaseAtom.current = phase;
  configAtom.current = config;
  const environmentId = EnvironmentId.make("env");
  const {
    addPastedTextAttachment,
    clearDraftAttachments,
    draftImportsPending,
    readDraftAttachments,
  } = await import("./composerAttachments.ts");

  // Reopening the same queued edit reuses its key while the canceled paste is still writing.
  const canceled = addPastedTextAttachment({ key: "queued-edit", environmentId, text: "old" });
  clearDraftAttachments("queued-edit", environmentId);
  expect(draftImportsPending("queued-edit")).toBe(false);
  const reopened = addPastedTextAttachment({
    key: "queued-edit",
    environmentId,
    text: "a long paste",
    existingAttachmentNames: ["pasted-text.txt"],
  });
  await Promise.all([canceled, reopened]);
  expect(readDraftAttachments("queued-edit").map(({ name }) => name)).toEqual([
    "pasted-text-2.txt",
  ]);
});

it("migrates attachments across environments, invalidating old-env uploads and cleaning up the old key", async () => {
  vi.resetModules();
  const phase = Atom.make<"reconnecting" | "connected">("connected").pipe(Atom.keepAlive);
  const serverConfig = { environment: { capabilities: {} } };
  const config = Atom.make<typeof serverConfig | null>(serverConfig).pipe(Atom.keepAlive);
  const atoms = AtomRegistry.make();
  registry.current = atoms;
  phaseAtom.current = phase;
  configAtom.current = config;
  runAttachmentUploadCycle.mockClear();
  runAttachmentUploadCycle.mockReturnValue(
    Effect.succeed({ status: "uploaded", attachmentId: "uploaded-id" }),
  );
  const envA = EnvironmentId.make("env-a");
  const envB = EnvironmentId.make("env-b");
  const { moveDraftAttachments, readDraftAttachments, restoreDraftAttachments } =
    await import("./composerAttachments.ts");

  restoreDraftAttachments("env-a:thread-1", envA, [
    {
      id: "att-1",
      kind: "image",
      path: "composer-attachments/photo.png",
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 10,
      width: 1,
      height: 1,
      thumbnailPath: "",
    },
  ]);
  expect(runAttachmentUploadCycle).toHaveBeenCalledTimes(1);

  moveDraftAttachments("env-a:thread-1", "env-b:thread-1", envB, envA);
  expect(readDraftAttachments("env-a:thread-1")).toEqual([]);
  expect(readDraftAttachments("env-b:thread-1").map(({ id }) => id)).toEqual(["att-1"]);
  expect(runAttachmentUploadCycle).toHaveBeenCalledTimes(2);

  // Switching back to env-a must not reuse the invalidated old-env upload promise.
  moveDraftAttachments("env-b:thread-1", "env-a:thread-1", envA, envB);
  expect(readDraftAttachments("env-b:thread-1")).toEqual([]);
  expect(readDraftAttachments("env-a:thread-1").map(({ id }) => id)).toEqual(["att-1"]);
  expect(runAttachmentUploadCycle).toHaveBeenCalledTimes(3);
});
