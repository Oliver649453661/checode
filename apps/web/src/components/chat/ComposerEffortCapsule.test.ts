import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProviderModel,
} from "@cheche/contracts";
import { createModelCapabilities } from "@cheche/shared/model";
import { describe, expect, it } from "vite-plus/test";

import {
  computeCapsuleDragRatio,
  effortStepColor,
  resolveEffortCapsuleState,
  snapCapsuleRatioToIndex,
} from "./ComposerEffortCapsule";
import { getTraitsSectionVisibility, type TraitsSelectionInput } from "./TraitsPicker";

function makeTraitsInput(
  models: ReadonlyArray<ServerProviderModel>,
  model: string,
): TraitsSelectionInput {
  return {
    provider: ProviderDriverKind.make("codex"),
    instanceId: ProviderInstanceId.make("codex"),
    models,
    model,
    modelOptions: [],
    onModelOptionsChange: () => {},
  };
}

describe("ComposerEffortCapsule logic & B. Soft Pastel Aurora mapping", () => {
  it("keeps each supported level distinct on the four-color scale", () => {
    const stops = ["#A5B4FC", "#D8B4FE", "#F472B6", "#FDE68A"] as const;
    for (const count of [2, 3, 4, 5, 6]) {
      const colors = Array.from({ length: count }, (_, i) =>
        effortStepColor(stops, i / (count - 1)),
      );
      expect(colors[0]).toBe(stops[0]);
      expect(colors.at(-1)).toBe(stops[3]);
      expect(new Set(colors).size).toBe(count);
      if (count === 4) expect(colors).toEqual([...stops]);
    }
  });

  it("tracks arbitrary positions along the rail and resolves supported levels on release", () => {
    const rectLeft = 100;
    const thumbInsetPx = 13;
    for (const width of [108, 130, 152, 188]) {
      const at = (ratio: number) =>
        computeCapsuleDragRatio(
          rectLeft + thumbInsetPx + ratio * (width - 2 * thumbInsetPx),
          rectLeft,
          width,
        );
      expect(at(0.37)).toBeCloseTo(0.37);
      expect(at(0.38)).toBeCloseTo(0.38);
      for (const count of [2, 3, 4, 5, 6]) {
        for (let index = 0; index < count; index++) {
          expect(snapCapsuleRatioToIndex(at(index / (count - 1)), count)).toBe(index);
        }
      }
      expect(computeCapsuleDragRatio(rectLeft - 30, rectLeft, width)).toBe(0);
      expect(computeCapsuleDragRatio(rectLeft + width + 30, rectLeft, width)).toBe(1);
    }
  });

  it("shows the capsule only when the model exposes a reasoning select with >= 2 selectable choices", () => {
    const models: ReadonlyArray<ServerProviderModel> = [
      {
        slug: "gpt-5.4",
        name: "GPT-5.4",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [
            {
              id: "reasoningEffort",
              label: "Reasoning effort",
              type: "select",
              currentValue: "high",
              promptInjectedValues: ["ultrathink"],
              options: [
                { id: "low", label: "Low" },
                { id: "medium", label: "Medium" },
                { id: "high", label: "High" },
                { id: "xhigh", label: "Extra High" },
                { id: "ultrathink", label: "Ultrathink" },
              ],
            },
            {
              id: "fastMode",
              label: "Fast mode",
              type: "boolean",
              currentValue: true,
            },
          ],
        }),
      },
      {
        slug: "single-level",
        name: "Single Level",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [
            {
              id: "reasoningEffort",
              label: "Reasoning effort",
              type: "select",
              currentValue: "high",
              options: [{ id: "high", label: "High" }],
            },
          ],
        }),
      },
      {
        slug: "no-reasoning",
        name: "No Reasoning",
        isCustom: false,
        capabilities: createModelCapabilities({ optionDescriptors: [] }),
      },
    ];

    const stateFor = (model: string) =>
      resolveEffortCapsuleState(getTraitsSectionVisibility(makeTraitsInput(models, model)));
    const state = stateFor("gpt-5.4");
    expect(state?.choices.map((choice) => choice.id)).toEqual(["low", "medium", "high", "xhigh"]);
    expect(stateFor("single-level")).toBeNull();
    expect(stateFor("no-reasoning")).toBeNull();
    expect(resolveEffortCapsuleState(null)).toBeNull();
  });
});
