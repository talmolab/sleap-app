/**
 * Full Configuration's tracker options: search lands on them (opening the
 * classic Advanced group when needed) and offers only the selected tracker
 * family's; Identity Linking is a named switch; the MOT similarity select is
 * named.
 */
import { describe, it, expect, afterEach, vi } from "../bun-test";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { INFERENCE_DEFAULTS } from "@/lib/inferenceDefaults";
import type { InferenceConfigValues } from "@/components/dialogs/InferenceConfigDialog";

const realPlatform = await import("@/platform");
vi.mock("@/platform", () => ({ ...realPlatform, isTauri: true }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async () => "cpu",
  Channel: class {},
  convertFileSrc: (p: string) => p,
}));

const { InferenceConfigDialog } = await import("@/components/dialogs/InferenceConfigDialog");

// jsdom has no layout: scrolling to a field is a no-op here.
Element.prototype.scrollIntoView = () => {};

afterEach(() => cleanup());

function open(values: Partial<InferenceConfigValues> = {}, nodes = ["head", "tail"]) {
  return render(
    <InferenceConfigDialog
      open={true}
      onClose={() => {}}
      values={{ ...(INFERENCE_DEFAULTS as unknown as InferenceConfigValues), ...values }}
      onUpdate={() => {}}
      pipeline="top-down"
      tracking={true}
      onTrackingChange={() => {}}
      skeletonNodes={nodes}
    />,
  );
}

function search(text: string): string[] {
  fireEvent.change(screen.getByPlaceholderText("Search parameters..."), { target: { value: text } });
  // A result reads "<field><section>"; the left nav's bare section links aren't results.
  return screen
    .queryAllByRole("button")
    .map((b) => b.textContent ?? "")
    .filter((t) => /.(Tracking|MOT Tracker)$/.test(t));
}

describe("Full Configuration — tracker options", () => {
  it("search opens the collapsed classic Advanced group to reach a new classic option", async () => {
    open({ trackerMethod: "simple" });
    expect(document.querySelector("#field-candidates")).toBeNull();
    fireEvent.change(screen.getByPlaceholderText("Search parameters..."), { target: { value: "candidates" } });
    fireEvent.click(screen.getByRole("button", { name: /Candidates/ }));
    await waitFor(() => expect(document.querySelector("#field-candidates")).not.toBeNull());
    // …and is highlighted once the group has rendered.
    expect(document.querySelector("#field-candidates")!.className).toContain("ring-2");
  });

  it("offers only the selected tracker family's options", () => {
    open({ trackerMethod: "simple" });
    expect(search("track buffer")).toEqual([]);
    expect(search("oks stddev").some((t) => t.startsWith("OKS Stddev"))).toBe(true);
    cleanup();
    open({ trackerMethod: "bytetrack" });
    expect(search("track buffer").some((t) => t.startsWith("Track Buffer"))).toBe(true);
    expect(search("candidates")).toEqual([]);
    expect(search("appearance weight")).toEqual([]);
  });

  it("Identity Linking is a named switch, on and locked when a MOT tracker knows the animal count", () => {
    open({ trackerMethod: "simple", linkTracklets: false });
    const sw = screen.getByRole("switch", { name: "Identity Linking" });
    expect(sw.getAttribute("aria-checked")).toBe("false");
    cleanup();
    open({ trackerMethod: "sort", maxTracks: 2, linkTracklets: false });
    const locked = screen.getByRole("switch", { name: "Identity Linking" });
    expect(locked.getAttribute("aria-checked")).toBe("true");
    expect((locked as HTMLButtonElement).disabled).toBe(true);
  });

  it("names the MOT similarity select, and shows the preset for a 1-node skeleton", () => {
    open({ trackerMethod: "sort", motSimilarity: "oks" }, ["pellet"]);
    const select = screen.getByRole("combobox", { name: "Similarity" });
    expect(select.textContent).toMatch(/Preset/);
    // OKS isn't used on one node, so its spread isn't offered.
    expect(document.querySelector("#field-motoksstddev")).toBeNull();
  });
});
