/**
 * The Inference panel's Models drop box: click opens the same picker, a
 * desktop drop adds model folders (or a file's folder) through the same path,
 * and on a worker a dropped path given as text is added.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from "../bun-test";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";

type DropPayload = { type: "enter" | "over" | "leave" | "drop"; position: { x: number; y: number }; paths: string[] };
let dropHandler: ((e: { payload: DropPayload }) => void) | null = null;
const toasts: string[] = [];

vi.mock("@/lib/platform", () => ({ isTauri: true, isMac: false, modKey: "Ctrl" }));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: async (fn: (e: { payload: DropPayload }) => void) => {
      dropHandler = fn;
      return () => {
        dropHandler = null;
      };
    },
  }),
}));
vi.mock("@tauri-apps/plugin-fs", () => ({
  stat: async (p: string) => ({ isDirectory: !/\.(ckpt|yaml|json|onnx)$/.test(p) }),
}));
vi.mock("@/lib/notify", () => ({
  toast: Object.assign((m: string) => void toasts.push(m), { error: vi.fn(), success: vi.fn(), info: vi.fn() }),
}));

const { ModelDropzone } = await import("@/components/panels/ModelDropzone");

beforeEach(() => {
  toasts.length = 0;
  dropHandler = null;
});
afterEach(cleanup);

/** A Tauri drop at the box (happy-dom rects are all zero, so (0,0) is "over" it). */
function tauriDrop(paths: string[]) {
  dropHandler!({ payload: { type: "drop", position: { x: 0, y: 0 }, paths } });
}

function textDrop(el: HTMLElement, text: string, files: File[] = []) {
  fireEvent.drop(el, {
    dataTransfer: { getData: (t: string) => (t === "text/plain" ? text : ""), files },
  });
}

describe("ModelDropzone", () => {
  it("clicking opens the picker", () => {
    const onBrowse = vi.fn();
    render(<ModelDropzone remote={false} onBrowse={onBrowse} onAdd={() => {}} />);
    fireEvent.click(screen.getByTestId("model-dropzone"));
    expect(onBrowse).toHaveBeenCalledTimes(1);
  });

  it("a desktop drop adds folders, and a model file's folder", async () => {
    const added: string[][] = [];
    render(<ModelDropzone remote={false} onBrowse={() => {}} onAdd={(p) => added.push(p)} />);
    await waitFor(() => expect(dropHandler).not.toBeNull());
    tauriDrop(["/m/centroid", "/m/ci/best.ckpt"]);
    await waitFor(() => expect(added).toEqual([["/m/centroid", "/m/ci"]]));
  });

  it("on a worker, local files explain themselves and a text path is added", async () => {
    const added: string[][] = [];
    render(<ModelDropzone remote onBrowse={() => {}} onAdd={(p) => added.push(p)} />);
    await waitFor(() => expect(dropHandler).not.toBeNull());
    tauriDrop(["/Users/me/models/ci"]);
    expect(added).toEqual([]);
    expect(toasts[0]).toMatch(/worker can't see files on this computer/);
    textDrop(screen.getByTestId("model-dropzone"), "/w/models/ci");
    expect(added).toEqual([["/w/models/ci"]]);
    expect(screen.getByTestId("model-dropzone").textContent).toMatch(/browse the worker/);
  });

  it("does nothing while a run is going", async () => {
    const added: string[][] = [];
    const onBrowse = vi.fn();
    render(<ModelDropzone remote={false} disabled onBrowse={onBrowse} onAdd={(p) => added.push(p)} />);
    await waitFor(() => expect(dropHandler).not.toBeNull());
    tauriDrop(["/m/centroid"]);
    fireEvent.click(screen.getByTestId("model-dropzone"));
    await new Promise((r) => setTimeout(r, 0));
    expect(added).toEqual([]);
    expect(onBrowse).not.toHaveBeenCalled();
  });
});
