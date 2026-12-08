/**
 * The box settings show the smallest box-crop window (`crop_bbox_min_size`)
 * for a box pair's crop model, empty for Auto, for both box pairs.
 */
import { describe, it, expect, afterEach } from "../bun-test";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { useTrainingStore, getConfigSlots, type ConfigFile, type ConfigHyperparams, type ModelType } from "@/stores/trainingStore";
import { getRecommendedProfileForHead, slotToHeadType } from "@/lib/trainingProfiles";
import { BboxTrainingFields } from "@/components/panels/BboxTrainingFields";

function configs(modelType: ModelType): ConfigFile[] {
  return getConfigSlots(modelType).map((slot) => {
    const p = getRecommendedProfileForHead(slotToHeadType(modelType, slot), null)!;
    return useTrainingStore.getState().parseYamlConfig(p.content, p.filename, slot)!;
  });
}

afterEach(cleanup);

describe("BboxTrainingFields: min crop window", () => {
  for (const modelType of ["top_down_bbox", "top_down_bbox_id"] as const) {
    it(`edits it for ${modelType}, empty meaning Auto`, () => {
      const calls: [string, Partial<ConfigHyperparams>][] = [];
      const onUpdateSlot = (slot: string, updates: Partial<ConfigHyperparams>) => void calls.push([slot, updates]);
      render(<BboxTrainingFields modelType={modelType} configs={configs(modelType)} onUpdateSlot={onUpdateSlot} />);
      const input = screen.getByTestId("crop-bbox-min-size") as HTMLInputElement;
      expect(input.value).toBe("");
      expect(input.placeholder).toBe("Auto");
      fireEvent.change(input, { target: { value: "64" } });
      fireEvent.blur(input);
      expect(calls).toContainEqual(["centered_instance", { cropBboxMinSize: 64 }]);
    });
  }

  it("isn't shown for a detector alone", () => {
    render(<BboxTrainingFields modelType="bbox" configs={configs("bbox")} onUpdateSlot={() => {}} />);
    expect(screen.queryByTestId("crop-bbox-min-size")).toBeNull();
  });
});
