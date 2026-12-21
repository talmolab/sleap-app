/**
 * The Inference Configuration header's skeleton switch on a project with
 * several skeletons: a segmented switch for up to 3, the searchable picker
 * from 4 skeletons up.
 */
import { describe, it, expect, afterEach, beforeAll } from "../bun-test";
import { mock } from "bun:test";
import { render, screen, fireEvent, cleanup, act } from "@testing-library/react";
import { INFERENCE_DEFAULTS } from "@/lib/inferenceDefaults";
import type { InferenceConfigValues } from "@/components/dialogs/InferenceConfigDialog";

const { InferenceConfigDialog } = await import("@/components/dialogs/InferenceConfigDialog");

beforeAll(() => {
  Element.prototype.scrollIntoView = () => {};
  if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
});

afterEach(() => cleanup());

const NAMES = ["mouse", "pellet", "lever", "spout", "door"];

function open(count: number, onSkeletonChange = mock((_v: string) => {})) {
  render(
    <InferenceConfigDialog
      open={true}
      onClose={() => {}}
      values={INFERENCE_DEFAULTS as unknown as InferenceConfigValues}
      onUpdate={() => {}}
      pipeline="top-down"
      tracking={false}
      onTrackingChange={() => {}}
      skeletonNodes={["head", "tail"]}
      skeletonTabs={NAMES.slice(0, count).map((n, i) => ({ value: String(i), label: n }))}
      activeSkeleton="0"
      onSkeletonChange={onSkeletonChange}
    />,
  );
  return onSkeletonChange;
}

describe("Inference Configuration skeleton switch", () => {
  it("is a segmented switch for 3 skeletons", () => {
    open(3);
    expect(screen.getByTestId("inference-config-skeleton-tab-lever")).toBeTruthy();
    expect(screen.queryByTestId("inference-config-skeleton-choice-picker")).toBeNull();
  });

  it("is a searchable picker for 5 skeletons", async () => {
    const onChange = open(5);
    expect(screen.queryByTestId("inference-config-skeleton-tab-lever")).toBeNull();
    const trigger = screen.getByTestId("inference-config-skeleton-choice-picker");
    expect(trigger.textContent).toContain("mouse");
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
    fireEvent.click(trigger);
    const search = await screen.findByPlaceholderText("Search skeletons…");
    act(() => {
      fireEvent.change(search, { target: { value: "do" } });
    });
    expect(screen.queryByTestId("inference-config-skeleton-choice-picker-option-mouse")).toBeNull();
    act(() => {
      fireEvent.click(screen.getByTestId("inference-config-skeleton-choice-picker-option-door"));
    });
    expect(onChange).toHaveBeenCalledWith("4");
  });
});
