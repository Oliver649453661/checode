import { assert, describe, it } from "@effect/vitest";

import {
  Che_CODE_DEVICE_TOOL_INSTRUCTIONS,
  Che_CODE_ORCHESTRATION_INSTRUCTIONS,
  cheAcpPromptWithInstructions,
  cheOrchestrationPrompt,
  cheOrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("Che device instructions", () => {
  it("reach OpenCode and Cursor only when the session holds device access", () => {
    assert.include(cheOrchestrationSystemPrompt(true, true), Che_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(cheOrchestrationSystemPrompt(true, false), "## CheCode devices");
    assert.isUndefined(cheOrchestrationSystemPrompt(false, true));

    const firstRun = (hasDeviceTools: boolean) =>
      cheOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasCheMcp: true,
        hasDeviceTools,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
      });
    assert.include(firstRun(true), Che_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(firstRun(false), "## CheCode devices");

    const laterRun = (deviceInstructionsDelivered: boolean) =>
      cheOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasCheMcp: true,
        hasDeviceTools: true,
        orchestrationDelivered: true,
        deviceInstructionsDelivered,
      });
    assert.include(laterRun(false), Che_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(laterRun(false), Che_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(laterRun(true), "Check the login screen.");

    // A provider's own guidance reaches a conversation that already had the rest.
    const providerRun = (providerInstructionsDelivered: boolean) =>
      cheOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasCheMcp: true,
        hasDeviceTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), Che_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = { interactionMode: "default", hasCheMcp: true, hasDeviceTools: false } as const;
    const withDevices = cheAcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    assert.include(withDevices, Che_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      cheAcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(cheAcpPromptWithInstructions({ prompt: "Hi.", state }), "## CheCode devices");
    const withProxy = cheAcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(cheAcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });
});
