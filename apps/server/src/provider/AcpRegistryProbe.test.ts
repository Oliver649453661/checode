import { ProviderInstanceId } from "@cheche/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as AcpSessionRuntime from "@cheche/provider-acp/server/AcpSessionRuntime";
import {
  acpRegistryProbeFailure,
  acpRegistryProbeResult,
  normalizeAcpRegistryAuthMethods,
  normalizeAcpRegistryCommands,
} from "@cheche/provider-acp-registry/testing";

const instanceId = ProviderInstanceId.make("acpRegistry_codex");

describe("ACP Registry probe", () => {
  it("normalizes auth methods, grouped and large model catalogs, and capabilities", () => {
    const codexModel = '["codex","gpt-6.1-sol"]';
    const goModel = '["opencode-go","deepseek-v4.1-flash"]';
    const result = acpRegistryProbeResult(instanceId, {
      sessionId: "probe-session",
      initializeResult: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          auth: { logout: {} },
          sessionCapabilities: { list: {}, resume: {} },
        },
        authMethods: [
          { id: "chatgpt", name: "ChatGPT" },
          {
            id: "api-key",
            name: "API key",
            type: "env_var",
            vars: [{ name: "OPENAI_API_KEY", label: "OpenAI API key" }],
          },
          { id: "login", name: "Terminal login", type: "terminal" },
        ],
      },
      sessionSetupResult: {
        sessionId: "probe-session",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: goModel,
            options: [
              {
                groupId: "codex",
                name: "Codex",
                options: [
                  { value: codexModel, name: "GPT-6.1 Sol" },
                  { value: codexModel, name: "Duplicate" },
                ],
              },
              {
                groupId: "opencode-go",
                name: "OpenCode Go",
                options: [{ value: goModel, name: "DeepSeek V4.1 Flash" }],
              },
            ],
          },
          {
            id: "effort",
            name: "Effort",
            category: "thought_level",
            type: "select",
            currentValue: "high",
            options: [
              {
                groupId: "effort",
                name: "Effort",
                options: [
                  { value: "medium", name: "Medium" },
                  { value: "high", name: "High" },
                ],
              },
            ],
          },
          {
            id: "mode",
            name: "Mode",
            category: "mode",
            type: "select",
            currentValue: "ask",
            options: [{ value: "ask", name: "Ask" }],
          },
        ],
      },
      modelConfigId: "model",
    } satisfies AcpSessionRuntime.AcpSessionRuntimeStartResult);

    expect(result.authMethods).toEqual([
      { id: "chatgpt", name: "ChatGPT", description: null, type: "agent" },
      {
        id: "api-key",
        name: "API key",
        description: null,
        type: "env_var",
        envVarNames: ["OPENAI_API_KEY"],
      },
      { id: "login", name: "Terminal login", description: null, type: "terminal" },
    ]);
    expect(result.models).toEqual([
      { id: codexModel, name: "GPT-6.1 Sol", description: null },
      { id: goModel, name: "DeepSeek V4.1 Flash", description: null },
    ]);
    expect(result.currentModelId).toBe(goModel);
    expect(result.modelOptionIds).toEqual(["effort"]);
    expect(result.configOptions.map((option) => [option.id, option.role])).toEqual([
      ["effort", "reasoning"],
      ["mode", "mode"],
    ]);

    const largeOptions = Array.from({ length: 435 }, (_, index) => ({
      value: `kilo/model-${index}`,
      name: `Model ${index}`,
    }));
    const large = acpRegistryProbeResult(instanceId, {
      sessionId: "probe-session",
      initializeResult: { protocolVersion: 1 },
      sessionSetupResult: {
        sessionId: "probe-session",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "kilo/model-0",
            options: largeOptions,
          },
        ],
      },
      modelConfigId: "model",
    } satisfies AcpSessionRuntime.AcpSessionRuntimeStartResult);
    expect(large.models).toHaveLength(largeOptions.length);
  });

  it("composes shell-quoted terminal auth commands from the resolved spawn recipe", () => {
    expect(
      normalizeAcpRegistryAuthMethods(
        [
          {
            id: "login",
            name: "Terminal login",
            type: "terminal",
            args: ["auth", "log in"],
            env: { FORCE_TTY: "1" },
          },
        ],
        { command: "/opt/agents/devin", args: ["--acp"] },
      ),
    ).toEqual([
      {
        id: "login",
        name: "Terminal login",
        description: null,
        type: "terminal",
        command: "FORCE_TTY=1 /opt/agents/devin --acp auth 'log in'",
      },
    ]);
  });

  it("routes dollar-prefixed ACP commands to skills with case-insensitive deduplication", () => {
    expect(
      normalizeAcpRegistryCommands([
        { name: "$workspace-skill", description: "Run the workspace skill" },
        { name: "$WORKSPACE-SKILL", description: "duplicate" },
        { name: "$", description: "empty" },
        { name: "review", description: "Review changes" },
      ]),
    ).toEqual({
      slashCommands: [{ name: "review", description: "Review changes" }],
      skills: [
        {
          name: "workspace-skill",
          description: "Run the workspace skill",
          path: "acp://skill/workspace-skill",
          scope: "agent",
          enabled: true,
        },
      ],
    });
  });

  it("distinguishes authentication failures from generic probe failures", () => {
    const advertised = normalizeAcpRegistryAuthMethods([
      { id: "grok-login", name: "Log in with Grok" },
    ]);
    const authCause = new EffectAcpErrors.AcpRequestError({
      code: -32000,
      errorMessage: "login required",
    });
    expect(acpRegistryProbeFailure(authCause, advertised)).toMatchObject({
      reason: "authentication_failed",
      cause: authCause,
      authMethods: advertised,
    });
    expect(
      acpRegistryProbeFailure(
        new EffectAcpErrors.AcpTransportError({
          detail: "Authentication required",
          cause: "credentials missing",
        }),
      ).reason,
    ).toBe("authentication_failed");
    const genericCause = new EffectAcpErrors.AcpTransportError({
      detail: "connection closed",
      cause: "closed",
    });
    expect(acpRegistryProbeFailure(genericCause)).toMatchObject({
      reason: "probe_failed",
      cause: genericCause,
    });
    expect(
      acpRegistryProbeFailure(
        new EffectAcpErrors.AcpTransportError({
          detail: "Failed while logging request",
          cause: "logging failed",
        }),
      ).reason,
    ).toBe("probe_failed");
  });
});
