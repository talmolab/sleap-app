/**
 * A dropped image folder is previewed before anything is added: how many
 * images (never each name), and what it leaves out (other files by name,
 * subfolders by count). One without images says so instead of the generic
 * "can't add" toast. The listing comes from one native directory read.
 */
import { describe, it, expect, beforeEach, vi } from "../bun-test";
import { Labels } from "@talmolab/sleap-io.js";
import { useAppStore } from "@/stores/appStore";

const mockToast = vi.fn();
const mockOpenOrFocusMedia = vi.fn(async () => {});
let choiceAnswer: string | null = null;
const choiceRequests: Array<{ title: string; message: string }> = [];
const mockChoice = vi.fn(async (req: { title: string; message: string }) => {
  choiceRequests.push(req);
  return choiceAnswer;
});
type Listing = { images: string[]; skipped: string[]; skippedCount: number; subfolderCount: number };
let listings: Record<string, Listing> = {};
const mockInvoke = vi.fn(async (cmd: string, args: { path: string }) =>
  cmd.endsWith("list_image_files") ? (listings[args.path] ?? null) : null
);

vi.mock("@/lib/notify", () => ({
  toast: Object.assign(mockToast, { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }),
}));
vi.mock("@/lib/windowRouting", () => ({ openOrFocusMediaPaths: mockOpenOrFocusMedia }));
vi.mock("@/stores/choiceStore", () => ({ choiceDialog: mockChoice }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mockInvoke }));

const { routeDroppedPaths } = await import("@/lib/windowDrop");

const FRAMES: Listing = {
  images: ["/d/frames/f10.png", "/d/frames/f2.png", "/d/frames/f1.png"],
  skipped: ["a.txt", "b.yaml"],
  skippedCount: 2,
  subfolderCount: 1,
};

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState());
  for (const m of [mockToast, mockOpenOrFocusMedia, mockChoice, mockInvoke]) m.mockClear();
  choiceAnswer = null;
  choiceRequests.length = 0;
  listings = { "/d/frames": FRAMES };
});

describe("dropping an image folder on the Welcome screen", () => {
  it("previews the image count and what is skipped, then opens it", async () => {
    choiceAnswer = "open";
    await routeDroppedPaths(["/d/frames"]);
    expect(choiceRequests).toHaveLength(1);
    expect(choiceRequests[0]!.title).toBe("Open this image folder?");
    expect(choiceRequests[0]!.message).toBe(
      "frames/: 3 images. Skipped 2 files (a.txt, b.yaml) and 1 subfolder"
    );
    expect(mockOpenOrFocusMedia).toHaveBeenCalledWith(["/d/frames/"]);
  });

  it("opens nothing when the preview is cancelled", async () => {
    await routeDroppedPaths(["/d/frames"]);
    expect(mockOpenOrFocusMedia).not.toHaveBeenCalled();
  });

  it("reads each folder once", async () => {
    choiceAnswer = "open";
    await routeDroppedPaths(["/d/frames"]);
    expect(mockInvoke.mock.calls.filter(([c]) => String(c).endsWith("list_image_files"))).toHaveLength(1);
  });

  it("says a folder has no images, naming what it holds, without a dialog", async () => {
    listings = { "/d/empty": { images: [], skipped: ["notes.txt"], skippedCount: 1, subfolderCount: 0 } };
    await routeDroppedPaths(["/d/empty"]);
    expect(mockChoice).not.toHaveBeenCalled();
    expect(mockToast).toHaveBeenCalledTimes(1);
    expect(mockToast).toHaveBeenCalledWith("No images in empty/ (only 1 file (notes.txt))");
  });

  it("opens a dropped video straight away, with no preview", async () => {
    await routeDroppedPaths(["/d/clip.mp4"]);
    expect(mockChoice).not.toHaveBeenCalled();
    expect(mockOpenOrFocusMedia).toHaveBeenCalledWith(["/d/clip.mp4"]);
  });
});

describe("dropping an image folder on a loaded project", () => {
  it("names the folder and its image count in the Add prompt, not each file", async () => {
    useAppStore.setState({ labels: new Labels(), projectLoaded: true });
    await routeDroppedPaths(["/d/frames"]);
    expect(choiceRequests).toHaveLength(1);
    const msg = choiceRequests[0]!.message;
    expect(msg).toContain("this folder's images");
    expect(msg).toContain("frames/: 3 images. Skipped 2 files (a.txt, b.yaml) and 1 subfolder");
    expect(msg).not.toContain("f10.png");
    expect(msg).not.toContain("these 3 files");
  });
});
