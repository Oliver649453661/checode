import { assert, describe, it } from "@effect/vitest";

import {
  Che_CODE_DEVICE_TOOL_INSTRUCTIONS,
  Che_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
  Che_CODE_ORCHESTRATION_INSTRUCTIONS,
  cheAcpPromptWithInstructions,
  cheOrchestrationPrompt,
  cheOrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("Che device instructions", () => {
  it("route device work through device_open and give Claude the line that loads the tools", () => {
    for (const intent of ["`device_list`", "`device_open`", "`agent-device`", "ssh", "`hostId`"]) {
      assert.include(Che_CODE_DEVICE_TOOL_INSTRUCTIONS, intent);
    }
    assert.notInclude(Che_CODE_DEVICE_TOOL_INSTRUCTIONS, "ToolSearch");
    const loadLine =
      " Load them with ToolSearch `select:mcp__che-code__device_list,mcp__che-code__device_open,mcp__che-code__device_screenshot,mcp__che-code__device_close`.";
    assert.include(Che_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH, loadLine);
    assert.equal(
      Che_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH.replace(loadLine, ""),
      Che_CODE_DEVICE_TOOL_INSTRUCTIONS,
    );
  });

  it("open the app before the returned command's snapshots, screenshots and input", () => {
    assert.include(
      Che_CODE_DEVICE_TOOL_INSTRUCTIONS,
      "its snapshots, screenshots and input need `open <app>` first,",
    );
  });

  it("keep the failure rule from taking over or closing a session another thread holds", () => {
    // agent-device's DEVICE_IN_USE advice is to rerun with the owner's --session or close it first.
    assert.include(
      Che_CODE_DEVICE_TOOL_INSTRUCTIONS,
      "follow its advice once, but never reuse or close another session unless the user explicitly asked; if it still fails,",
    );
  });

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
