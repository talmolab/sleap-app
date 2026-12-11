/**
 * Inference ▸ Models: clicking the drop box opens the folder picker with
 * several folders selectable at once, and every folder picked is added.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from "../bun-test";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const realPlatform = await import("@/platform");
vi.mock("@/platform", () => ({ ...realPlatform, isTauri: true }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async () => "cpu",
  Channel: class {},
  convertFileSrc: (p: string) => p,
}));
const openCalls: Array<Record<string, unknown>> = [];
let picked: string[] | null = null;
vi.mock("@/lib/nativeDialog", () => ({
  open: async (opts: Record<string, unknown>) => {
    openCalls.push(opts);
    return picked;
  },
}));

let InferencePanel: typeof import("@/components/panels/InferencePanel").InferencePanel;
let useInferenceStore: typeof import("@/stores/inferenceStore").useInferenceStore;
let useEnvironmentStore: typeof import("@/stores/environmentStore").useEnvironmentStore;

beforeAll(async () => {
  ({ InferencePanel } = await import("@/components/panels/InferencePanel"));
  ({ useInferenceStore } = await import("@/stores/inferenceStore"));
  ({ useEnvironmentStore } = await import("@/stores/environmentStore"));
});

beforeEach(() => {
  openCalls.length = 0;
  useInferenceStore.setState({ status: "idle" } as never);
  useEnvironmentStore.setState({ tools: [{ name: "sleap-nn" }], detectionStatus: "done" } as never);
});

describe("Inference model folder picker", () => {
  it("asks for several folders and adds each one", async () => {
    picked = ["/models/250101.centroid", "/models/250101.centered_instance"];
    render(<InferencePanel />);
    fireEvent.click(screen.getByRole("button", { name: /Drag model folders here, or click to browse/ }));
    await waitFor(() => expect(openCalls).toHaveLength(1));
    expect(openCalls[0]).toMatchObject({ directory: true, multiple: true });
    await waitFor(() => {
      expect(screen.getByText(/250101\.centroid/)).toBeTruthy();
      expect(screen.getByText(/250101\.centered_instance/)).toBeTruthy();
    });
  });
});
