import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ANTIGRAVITY_DEFAULT_MODEL, type ChatAttachment } from "@cheche/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import {
  applyAntigravityAcpModelSelection,
  antigravityAuthMethodId,
  antigravityPermissionDisposition,
  antigravitySessionMeta,
  antigravitySessionMode,
  buildAntigravityPrompt,
  waitForAntigravityProfileMcpServers,
} from "./AntigravityAcpSupport.ts";

const modelConfig = {
  id: "model",
  name: "Model",
  type: "select",
  currentValue: "gemini-default",
  options: [
    { value: "gemini-default", name: "Gemini default" },
    { value: "gemini-saved", name: "Gemini saved" },
  ],
} satisfies EffectAcpSchema.SessionConfigOption;

function makeModelRuntime(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> = [modelConfig],
  failure?: EffectAcpErrors.AcpError,
) {
  const selections: string[] = [];
  return {
    runtime: {
      getConfigOptions: Effect.succeed(configOptions),
      setConfigOption: Effect.fn("AntigravityAcpSupportTest.setConfigOption")(
        (
          configId: string,
          value: string | boolean,
          options?: {
            readonly allowUnlistedValue?: boolean;
            readonly resendCurrentValue?: boolean;
          },
        ) =>
          Effect.gen(function* () {
            const current = configOptions.find((option) => option.id === configId)?.currentValue;
            if (current === value && options?.resendCurrentValue !== true) {
              return { configOptions };
            }
            selections.push(
              `${configId}=${String(value)}${options?.allowUnlistedValue === true ? " (unlisted)" : ""}`,
            );
            if (failure) return yield* failure;
            return { configOptions };
          }),
      ),
    },
    selections,
  };
}

describe("Antigravity session config and auth", () => {
  it("falls back from oauth-business to oauth-personal only when the runtime drops it", () => {
    const advertising = (...ids: ReadonlyArray<string>) =>
      ({
        protocolVersion: 1,
        authMethods: ids.map((id) => ({ id, name: id })),
      }) satisfies EffectAcpSchema.InitializeResponse;

    expect(
      antigravityAuthMethodId("oauth-business", advertising("oauth-personal", "gemini-api-key")),
    ).toBe("oauth-personal");
    expect(
      antigravityAuthMethodId("agent-platform", advertising("oauth-personal", "agent-platform")),
    ).toBe("agent-platform");
    expect(
      antigravityAuthMethodId("oauth-business", advertising("oauth-personal", "oauth-business")),
    ).toBe("oauth-business");
    expect(antigravityAuthMethodId("oauth-business", { protocolVersion: 1 })).toBe(
      "oauth-business",
    );
  });

  it("gates systemPrompt append on capability and eagerMcpServers on agy 1.5.26+", () => {
    const init = (version?: string, append = false) => ({
      protocolVersion: 1,
      ...(version === undefined ? {} : { agentInfo: { name: "agy", version } }),
      ...(append
        ? { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } }
        : {}),
    });
    expect(antigravitySessionMeta(init(undefined, true))).toBeUndefined();
    expect(antigravitySessionMeta(init(), "<x/>")).toBeUndefined();
    expect(antigravitySessionMeta(init("1.5.25", true), "<x/>", ["che-code"])).toEqual({
      antigravity: { systemPrompt: { append: "<x/>" } },
    });
    expect(antigravitySessionMeta(init("1.5.26"), undefined, ["che-code"])).toEqual({
      antigravity: { eagerMcpServers: ["che-code"] },
    });
    expect(antigravitySessionMeta(init("1.5.30", true), "<x/>", ["che-code"])).toEqual({
      antigravity: { systemPrompt: { append: "<x/>" }, eagerMcpServers: ["che-code"] },
    });
  });

  it("handles Auto mode negotiation, sandbox denials, and server-qualified Che MCP allowlisting", () => {
    const modes = (ids: ReadonlyArray<string>) => ({
      currentModeId: "default",
      availableModes: ids.map((id) => ({ id, name: id })),
    });
    expect(antigravitySessionMode("auto", modes(["default", "auto", "plan"]))).toBe("auto");
    expect(antigravitySessionMode("auto", modes(["default", "accept-edits", "plan"]))).toBe(
      "default",
    );

    const request = (
      title: string,
      kind: EffectAcpSchema.ToolKind = "execute",
      rawInput?: Record<string, unknown>,
      locations?: ReadonlyArray<{ path: string }>,
    ): EffectAcpSchema.RequestPermissionRequest => ({
      sessionId: "session-1",
      toolCall: {
        toolCallId: "call-1",
        title,
        kind,
        ...(rawInput === undefined ? {} : { rawInput }),
        ...(locations === undefined ? {} : { locations }),
      },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    });
    expect(
      antigravityPermissionDisposition({ runtimeMode: "auto", cwd: null }, request("Tool call")),
    ).toBe("ask");

    for (const sandboxPolicy of [
      { type: "readOnly" as const },
      { type: "workspaceWrite" as const, writableRoots: [] },
    ]) {
      expect(
        antigravityPermissionDisposition(
          { runtimeMode: "auto", cwd: "/workspace", sandboxPolicy },
          request("Edit", "edit", undefined, [{ path: "/outside-workspace/file.txt" }]),
        ),
      ).toBe("deny");
    }

    const policy = { runtimeMode: "auto" as const, cwd: "/workspace" };
    for (const cheCall of [
      request("Run mcp_che-code_che_thread_list?"),
      request("Run mcp_che-code_tool_call?", "execute", { name: "preview_status", arguments: {} }),
      request("MCP Tool tool_call", "execute", {
        ServerName: "che-code",
        ToolName: "tool_call",
        Arguments: { name: "preview_status", arguments: {} },
      }),
    ]) {
      expect(antigravityPermissionDisposition(policy, cheCall)).toBe("allow");
      expect(
        antigravityPermissionDisposition({ ...policy, approvalPolicy: "on-request" }, cheCall),
      ).toBe("ask");
      expect(
        antigravityPermissionDisposition(
          { ...policy, sandboxPolicy: { type: "readOnly" } },
          cheCall,
        ),
      ).toBe("deny");
    }
    expect(
      antigravityPermissionDisposition(
        { runtimeMode: "auto-accept-edits", cwd: "/workspace" },
        request("Run mcp_che-code_tool_search?"),
      ),
    ).toBe("allow");

    for (const spoofedOrOther of [
      request("Running preview_status"),
      request("Run mcp_che-code_tool_call?", "execute", { name: "unknown_tool", arguments: {} }),
      request("MCP Tool tool_call", "execute", {
        ServerName: "other",
        ToolName: "tool_call",
      }),
      request("Run mcp_github_create_issue", "execute", {
        ServerName: "che-code",
        ToolName: "delegate_task",
      }),
      request("Run mcp_che-code_preview_status", "execute", {
        CommandLine: "Run mcp_che-code_preview_status",
      }),
    ]) {
      expect(antigravityPermissionDisposition(policy, spoofedOrOther)).toBe("ask");
    }
  });
});

describe("applyAntigravityAcpModelSelection", () => {
  it.effect(
    "restores saved models, sends the model before first prompt, and allows unlisted models",
    () =>
      Effect.gen(function* () {
        const saved = makeModelRuntime();
        expect(
          yield* applyAntigravityAcpModelSelection({
            runtime: saved.runtime,
            model: "gemini-saved",
            mapError: (cause) => cause,
          }),
        ).toBe("gemini-saved");
        expect(saved.selections).toEqual(["model=gemini-saved"]);

        for (const requested of [undefined, ANTIGRAVITY_DEFAULT_MODEL]) {
          const native = makeModelRuntime();
          expect(
            yield* applyAntigravityAcpModelSelection({
              runtime: native.runtime,
              model: requested,
              mapError: (cause) => cause,
            }),
          ).toBe("gemini-default");
          expect(native.selections).toEqual([]);
        }

        const advertised = makeModelRuntime();
        expect(
          yield* applyAntigravityAcpModelSelection({
            runtime: advertised.runtime,
            model: ANTIGRAVITY_DEFAULT_MODEL,
            defaultModel: "gemini-default",
            mapError: (cause) => cause,
          }),
        ).toBe("gemini-default");
        expect(advertised.selections).toEqual(["model=gemini-default"]);

        const legacy = makeModelRuntime();
        expect(
          yield* applyAntigravityAcpModelSelection({
            runtime: legacy.runtime,
            model: ANTIGRAVITY_DEFAULT_MODEL,
            defaultModel: "gemini-saved-high",
            mapError: (cause) => cause,
          }),
        ).toBe("gemini-saved");
        expect(legacy.selections).toEqual(["model=gemini-saved"]);

        const unoffered = makeModelRuntime();
        expect(
          yield* applyAntigravityAcpModelSelection({
            runtime: unoffered.runtime,
            model: ANTIGRAVITY_DEFAULT_MODEL,
            defaultModel: "gemini-not-offered",
            mapError: (cause) => cause,
          }),
        ).toBe("gemini-default");
        expect(unoffered.selections).toEqual([]);

        const added = makeModelRuntime([{ ...modelConfig, currentValue: "gemini-added-later" }]);
        expect(
          yield* applyAntigravityAcpModelSelection({
            runtime: added.runtime,
            model: "gemini-added-later",
            mapError: (cause) => cause,
          }),
        ).toBe("gemini-added-later");
        expect(added.selections).toEqual(["model=gemini-added-later (unlisted)"]);

        const refusal = EffectAcpErrors.AcpRequestError.invalidParams(
          "Unknown model ID: gemini-removed",
        );
        const rejected = makeModelRuntime([modelConfig], refusal);
        const error = yield* applyAntigravityAcpModelSelection({
          runtime: rejected.runtime,
          model: "gemini-removed",
          mapError: (cause) => cause,
        }).pipe(Effect.flip);
        expect(error).toBe(refusal);
        expect(rejected.selections).toEqual(["model=gemini-removed (unlisted)"]);

        // Empty model catalog (e.g. loadCodeAssist EOF) maps -32602 to a transient transport error.
        for (const emptyConfig of [[], [{ ...modelConfig, options: [] }]] as const) {
          const emptyCatalog = makeModelRuntime(emptyConfig, refusal);
          const catalogError = yield* applyAntigravityAcpModelSelection({
            runtime: emptyCatalog.runtime,
            model: "gemini-saved",
            mapError: (cause) => cause,
          }).pipe(Effect.flip);
          expect(catalogError._tag).toBe("AcpTransportError");
          if (catalogError._tag === "AcpTransportError") {
            expect(catalogError.detail).toContain("model catalog");
            expect(catalogError.cause).toBe(refusal);
          }
        }

        // Auth errors (-32000) stay AcpRequestError even when the catalog is empty.
        const authError = EffectAcpErrors.AcpRequestError.authRequired();
        const unauthenticated = makeModelRuntime([], authError);
        const authFailure = yield* applyAntigravityAcpModelSelection({
          runtime: unauthenticated.runtime,
          model: "gemini-saved",
          mapError: (cause) => cause,
        }).pipe(Effect.flip);
        expect(authFailure).toBe(authError);
      }),
  );
});

const imageAttachment = {
  type: "image",
  id: "thread-00000000-0000-4000-8000-000000000001",
  name: "screen.png",
  mimeType: "image/png",
  sizeBytes: 1,
} satisfies ChatAttachment;

const textAttachment = {
  type: "file",
  id: "thread-00000000-0000-4000-8000-000000000002-tsx",
  name: "example.tsx",
  mimeType: "application/octet-stream",
  sizeBytes: 1,
} satisfies ChatAttachment;

const pdfAttachment = {
  type: "file",
  id: "thread-00000000-0000-4000-8000-000000000003-pdf",
  name: "report.pdf",
  mimeType: "application/pdf",
  sizeBytes: 1,
} satisfies ChatAttachment;

const fullCapabilities = { image: true, audio: true, embeddedContext: true };

const makeAttachmentFixture = Effect.fn("AntigravityAcpSupportTest.makeAttachmentFixture")(
  function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const attachmentsDir = yield* fs.makeTempDirectoryScoped({
      prefix: "che-antigravity-attachments-",
    });
    const resolve = (attachment: ChatAttachment) =>
      resolveAttachmentPath({ attachmentsDir, attachment });
    const write = Effect.fn("AntigravityAcpSupportTest.writeAttachment")(function* (
      attachment: ChatAttachment,
      content: string | Uint8Array,
    ) {
      const filePath = resolve(attachment);
      if (filePath === null) return yield* Effect.die(new Error("Invalid test attachment path."));
      if (typeof content === "string") yield* fs.writeFileString(filePath, content);
      else yield* fs.writeFile(filePath, content);
      return { filePath, uri: (yield* path.toFileUrl(filePath)).href };
    });
    return { fs, attachmentsDir, resolve, write };
  },
);

it.layer(NodeServices.layer)("buildAntigravityPrompt", (it) => {
  it.effect(
    "inlines images and UTF-8 files from the selected environment, skipping pasted text",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeAttachmentFixture();
        const other = yield* makeAttachmentFixture();
        const bytes = Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jY9kAAAAASUVORK5CYII=",
          "base64",
        );
        yield* fixture.write(imageAttachment, bytes);
        expect(
          yield* buildAntigravityPrompt({
            input: "  Explain this image.  ",
            attachments: [imageAttachment],
            resolveAttachmentPath: fixture.resolve,
            promptCapabilities: fullCapabilities,
          }),
        ).toEqual([
          { type: "text", text: "Explain this image." },
          { type: "image", data: bytes.toString("base64"), mimeType: "image/png" },
        ]);

        const source = '  const name = "caf\u00e9";\r\n';
        const upload = yield* fixture.write(textAttachment, source);
        yield* other.write(textAttachment, "Different environment.");
        expect(
          yield* buildAntigravityPrompt({
            input: undefined,
            attachments: [textAttachment],
            resolveAttachmentPath: fixture.resolve,
            promptCapabilities: fullCapabilities,
          }),
        ).toEqual([
          {
            type: "resource",
            resource: { uri: upload.uri, mimeType: "application/octet-stream", text: source },
          },
        ]);
        expect(yield* fixture.fs.readFileString(upload.filePath)).toBe(source);

        const pasted = {
          ...textAttachment,
          name: "pasted-text.txt",
          mimeType: "text/plain",
          source: { _tag: "pasted-text" as const },
        } satisfies ChatAttachment;
        yield* fixture.write(pasted, "A very large crash report");
        expect(
          yield* buildAntigravityPrompt({
            input: "Inspect pasted text.",
            attachments: [pasted],
            resolveAttachmentPath: fixture.resolve,
            promptCapabilities: fullCapabilities,
          }),
        ).toEqual([{ type: "text", text: "Inspect pasted text." }]);
      }),
  );

  it.effect.each([
    { name: "archive.zip", mimeType: "application/zip" },
    { name: "large.txt", mimeType: "text/plain", sizeBytes: 1024 * 1024 + 1 },
  ])("keeps $name as a path without reading it or consuming the media budget", (file) =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      const attachment = { ...textAttachment, sizeBytes: 50 * 1024 * 1024, ...file };
      const upload = yield* fixture.write(attachment, "");
      yield* fixture.fs.truncate(upload.filePath, attachment.sizeBytes);
      const pdf = yield* fixture.write(pdfAttachment, "");
      yield* fixture.fs.truncate(pdf.filePath, 50 * 1024 * 1024);
      const input = `Inspect ${upload.filePath}`;
      const prompt = yield* buildAntigravityPrompt({
        input,
        attachments: [attachment, pdfAttachment],
        resolveAttachmentPath: fixture.resolve,
        promptCapabilities: fullCapabilities,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fixture.fs,
          stream: () =>
            Effect.die(new Error("Path attachments must not be read into the prompt")).pipe(
              Stream.fromEffect,
            ),
        }),
      );
      expect(prompt).toEqual([
        { type: "text", text: input },
        {
          type: "resource_link",
          uri: pdf.uri,
          name: "report.pdf",
          mimeType: "application/pdf",
          size: 50 * 1024 * 1024,
        },
      ]);
    }),
  );

  it.effect("keeps attachments path-only when prompt capabilities are absent", () =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      const image = yield* fixture.write(imageAttachment, "pixels");
      const pdf = yield* fixture.write(pdfAttachment, "%PDF-1.7");
      const text = yield* fixture.write(textAttachment, "hello");
      const input = `Read ${image.filePath}, ${pdf.filePath}, ${text.filePath}`;
      const prompt = yield* buildAntigravityPrompt({
        input,
        attachments: [imageAttachment, pdfAttachment, textAttachment],
        resolveAttachmentPath: fixture.resolve,
        promptCapabilities: undefined,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fixture.fs,
          stream: () =>
            Effect.die(new Error("Unnegotiated attachments must not be read")).pipe(
              Stream.fromEffect,
            ),
        }),
      );
      expect(prompt).toEqual([{ type: "text", text: input }]);
    }),
  );

  it.effect("enforces the 30 MiB inline media cap and reports missing uploads", () =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      const missingError = yield* buildAntigravityPrompt({
        input: "Read this image.",
        attachments: [imageAttachment],
        resolveAttachmentPath: fixture.resolve,
        promptCapabilities: fullCapabilities,
      }).pipe(Effect.flip);
      expect(missingError).toMatchObject({
        _tag: "AcpRequestError",
        code: -32602,
        errorMessage: "Could not read attachment 'screen.png'.",
      });

      const imageBytes = 8 * 1024 * 1024;
      const images = [1, 2, 3, 4].map((index) => ({
        ...imageAttachment,
        id: `thread-00000000-0000-4000-8000-00000000010${index}`,
        name: `shot${index}.png`,
        sizeBytes: imageBytes,
      }));
      for (const image of images) {
        const upload = yield* fixture.write(image, "");
        yield* fixture.fs.truncate(upload.filePath, imageBytes);
      }
      const result = yield* buildAntigravityPrompt({
        input: "How many images?",
        attachments: images,
        resolveAttachmentPath: fixture.resolve,
        promptCapabilities: fullCapabilities,
      }).pipe(Effect.result);
      if (result._tag === "Failure") {
        expect(result.failure.message).toContain("30 MiB");
        return;
      }
      const inlineBytes = result.success.reduce(
        (total, block) =>
          block.type === "image" || block.type === "audio"
            ? total + Buffer.from(block.data, "base64").length
            : total,
        0,
      );
      expect(inlineBytes).toBeLessThanOrEqual(30 * 1024 * 1024);
    }),
  );
});

it.layer(NodeServices.layer)("waitForAntigravityProfileMcpServers", (it) => {
  it.effect("ignores tools left by an earlier process and gives up after the cap", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawnedAt = Date.UTC(2026, 0, 1);
      const profile = yield* fs.makeTempDirectoryScoped();
      const hubDir = path.join(profile, "antigravity-acp", "mcp", "hub");
      yield* fs.makeDirectory(hubDir, { recursive: true });
      yield* fs.utimes(hubDir, (spawnedAt - 1_000) / 1000, (spawnedAt - 1_000) / 1000);
      yield* fs.makeDirectory(path.join(profile, "config"));
      yield* fs.writeFileString(
        path.join(profile, "config", "mcp_config.json"),
        JSON.stringify({ mcpServers: { hub: { command: "x" } } }),
      );
      const staleInfo = yield* fs.stat(hubDir);
      const firstCheck = yield* Deferred.make<void>();
      const secondCheck = yield* Deferred.make<void>();
      let checks = 0;
      const fiber = yield* Effect.forkChild(
        waitForAntigravityProfileMcpServers(profile, spawnedAt).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            stat: () =>
              Effect.succeed(staleInfo).pipe(
                Effect.tap(() =>
                  Deferred.succeed(++checks === 1 ? firstCheck : secondCheck, undefined),
                ),
              ),
          }),
        ),
      );
      yield* Deferred.await(firstCheck);
      yield* TestClock.adjust("100 millis");
      yield* Deferred.await(secondCheck);
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(fiber);
    }),
  );
});
