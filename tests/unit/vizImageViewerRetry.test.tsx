/**
 * Training Monitor visualization: sleap-nn reports an epoch's end before it
 * writes that epoch's image, so the first read misses. The panel reads it again
 * and keeps the previous epoch's image up meanwhile.
 */
import { describe, it, expect, afterEach, vi } from "../bun-test";
import { act, cleanup, render, waitFor } from "@testing-library/react";

const files = new Map<string, Uint8Array>();
const reads: string[] = [];
const realPlatform = await import("@/platform");
vi.mock("@/platform", () => ({
  ...realPlatform,
  getPlatform: async () => ({
    readFile: async (p: string) => {
      reads.push(p);
      const b = files.get(p);
      if (!b) throw new Error("not found");
      return b;
    },
  }),
}));

const { VizImageViewer } = await import("@/components/monitors/VizImageViewer");
const { emptyModelProgress } = await import("@/stores/trainingStore");

let urlCount = 0;
URL.createObjectURL = () => `blob:viz-${++urlCount}`;
URL.revokeObjectURL = () => {};

function model(epochs: number[]) {
  return {
    ...emptyModelProgress("det"),
    runDir: "/run",
    epochSamples: epochs.map((epoch) => ({ epoch, trainLoss: 1, valLoss: 1 })),
  };
}
const img = (c: HTMLElement) => c.querySelector("img")?.getAttribute("src") ?? null;

describe("VizImageViewer", () => {
  afterEach(() => {
    cleanup();
    files.clear();
    reads.length = 0;
  });

  it("shows an epoch's image once it is written after the epoch's end", async () => {
    const { container } = render(<VizImageViewer model={model([0])} />);
    await waitFor(() => expect(reads).toContain("/run/viz/validation.0000.png"));
    expect(img(container)).toBeNull();
    files.set("/run/viz/validation.0000.png", new Uint8Array([1]));
    await waitFor(() => expect(img(container)).not.toBeNull(), { timeout: 3000 });
  });

  it("keeps the previous epoch's image until the next one is written", async () => {
    files.set("/run/viz/validation.0000.png", new Uint8Array([1]));
    const { container, rerender } = render(<VizImageViewer model={model([0])} />);
    await waitFor(() => expect(img(container)).not.toBeNull());
    const first = img(container);
    await act(async () => rerender(<VizImageViewer model={model([0, 1])} />));
    await waitFor(() => expect(reads).toContain("/run/viz/validation.0001.png"));
    expect(img(container)).toBe(first);
    files.set("/run/viz/validation.0001.png", new Uint8Array([2]));
    await waitFor(() => expect(img(container)).not.toBe(first), { timeout: 3000 });
  });
});
