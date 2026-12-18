/**
 * The Locate window's details pane (components/dialogs/LocateInspector.tsx):
 * the evidence for the selected file, the path change choosing it implies
 * with the other missing videos it finds, and what it reports back as the
 * user's decision. The filesystem and the video reader are stood in for.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from "../bun-test";
import { render, screen, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import type { LocateRequest } from "@/stores/locateStore";

let existing = new Set<string>();
let probeResult: { frames?: number; width?: number; height?: number; poster: string | null } | Error = { poster: null };

vi.mock("@/lib/fsGrants", () => ({
  nativePathExists: async (path: string) => existing.has(path),
}));
vi.mock("@/lib/videoProbe", () => ({
  canProbeVideo: (name: string) => /\.(mp4|avi)$/i.test(name),
  probeVideo: async () => {
    if (probeResult instanceof Error) throw probeResult;
    return probeResult;
  },
}));
vi.mock("@/components/dialogs/SlpPreviewView", () => ({
  SlpPreviewView: ({ header }: { header?: React.ReactNode }) => <div data-testid="slp-preview">{header}</div>,
}));

const { LocateInspector } = await import("@/components/dialogs/LocateInspector");
type Decision = import("@/components/dialogs/LocateInspector").LocateDecision;

const STORED = "/mnt/vast/lab/rig/cam1/clip.mp4";
const request: LocateRequest = {
  kind: "file",
  names: ["clip.mp4"],
  storedPath: STORED,
  expected: { frames: 1100, width: 384, height: 384 },
  otherMissing: ["/mnt/vast/lab/rig/cam2/clip.mp4", "/mnt/vast/lab/rig/cam3/b.mp4", "/home/x/elsewhere.mp4"],
  searchRoots: [],
  extensions: [".mp4"],
};
const select = (path: string) => ({
  selected: { path, entry: { name: path.slice(path.lastIndexOf("/") + 1), isDir: false, size: 2048 } },
  folder: path.slice(0, path.lastIndexOf("/")),
});

beforeEach(() => {
  existing = new Set(["V:\\lab\\rig\\cam2\\clip.mp4"]);
  probeResult = { frames: 1100, width: 384, height: 384, poster: null };
});
afterEach(cleanup);

function show(path: string, req: LocateRequest = request) {
  const decisions: Decision[] = [];
  render(<LocateInspector request={req} selection={select(path)} onDecision={(d) => decisions.push(d)} />);
  return decisions;
}

describe("LocateInspector — a video that matches", () => {
  it("says so, with what it checked", async () => {
    show("V:/lab/rig/cam1/clip.mp4");
    await waitFor(() => expect(screen.getByText("Looks like the same video")).toBeInTheDocument());
    expect(screen.getByText("1,100 frames, as in the project")).toBeInTheDocument();
    expect(screen.getByText("384 × 384, as in the project")).toBeInTheDocument();
    expect(screen.getByText("Same last 3 folders (lab/rig/cam1)")).toBeInTheDocument();
  });

  it("shows the path change, where the other missing videos land under it, and which are there", async () => {
    show("V:/lab/rig/cam1/clip.mp4");
    expect(screen.getByTestId("path-change-old")).toHaveTextContent("/mnt/vast");
    expect(screen.getByTestId("path-change-new")).toHaveTextContent("V:\\");
    const tree = screen.getByRole("list", { name: "Videos under the new place" });
    await waitFor(() => expect(within(tree).getAllByLabelText("Found")).toHaveLength(2));
    expect(within(tree).getAllByLabelText("Not there")).toHaveLength(1);
    expect(within(tree).getByText("this video")).toBeInTheDocument();
    expect(screen.getByText("Finds 1 of 2 other missing videos; 1 still missing.")).toBeInTheDocument();
    // The one stored under another root is said to be out of reach, not counted as missing.
    expect(screen.getByText(/1 other missing video is stored somewhere else/)).toBeInTheDocument();
  });

  it("reports the decision: the change, carried to the others and remembered unless unticked", async () => {
    const decisions = show("V:/lab/rig/cam1/clip.mp4");
    await waitFor(() => expect(decisions.at(-1)?.alsoFinds).toBe(1));
    expect(decisions.at(-1)).toEqual({
      path: "V:\\lab\\rig\\cam1\\clip.mp4",
      // The two prefixes and nothing else: this object is what gets saved.
      swap: { oldPrefix: "/mnt/vast", newPrefix: "V:" },
      applyToOthers: true,
      remember: true,
      alsoFinds: 1,
    });
    fireEvent.click(screen.getByRole("checkbox", { name: "Also locate the other videos it finds" }));
    await waitFor(() => expect(decisions.at(-1)?.applyToOthers).toBe(false));
    // Nothing else is located then, so nothing else is promised.
    expect(decisions.at(-1)?.alsoFinds).toBe(0);
    fireEvent.click(screen.getByRole("checkbox", { name: /Remember it on this computer/ }));
    await waitFor(() => expect(decisions.at(-1)?.remember).toBe(false));
  });

  it("takes an edited change only while it still leads to the file selected", async () => {
    const decisions = show("V:/lab/rig/cam1/clip.mp4");
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const [oldInput, newInput] = screen.getAllByRole("textbox");
    // A longer prefix on both sides: still this file.
    fireEvent.change(oldInput, { target: { value: "/mnt/vast/lab" } });
    // Quoted, as Explorer's "Copy as path" gives it.
    fireEvent.change(newInput, { target: { value: '"V:\\lab"' } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(decisions.at(-1)?.swap).toEqual({ oldPrefix: "/mnt/vast/lab", newPrefix: "V:/lab" }));
    // One that leads elsewhere is refused, and says so.
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getAllByRole("textbox")[1], { target: { value: "W:\\other" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(screen.getByText(/doesn.t lead to the file selected/)).toBeInTheDocument());
    expect(decisions.at(-1)).toMatchObject({ swap: null, applyToOthers: false, remember: false });
  });
});

describe("LocateInspector — a file that isn't it", () => {
  it("calls a video of another length a different video, and carries nothing over unless asked", async () => {
    probeResult = { frames: 3, width: 384, height: 384, poster: null };
    const decisions = show("V:/lab/rig/cam1/clip.mp4");
    await waitFor(() => expect(screen.getByText("Looks like a different video")).toBeInTheDocument());
    expect(screen.getByText("3 frames (the project has 1,100)")).toBeInTheDocument();
    await waitFor(() => expect(decisions.at(-1)).toMatchObject({ applyToOthers: false, remember: false }));
    expect(screen.getByRole("checkbox", { name: /Remember it on this computer/ })).not.toBeChecked();
    // The user can still ask for it.
    fireEvent.click(screen.getByRole("checkbox", { name: /Remember it on this computer/ }));
    await waitFor(() => expect(decisions.at(-1)?.remember).toBe(true));
  });

  it("says a renamed file tells nothing about the others", async () => {
    const decisions = show("V:/lab/rig/cam1/take3.mp4");
    expect(screen.getByText(/another name than the project.s, so only this video is located/)).toBeInTheDocument();
    await waitFor(() => expect(decisions.at(-1)).toMatchObject({ swap: null, applyToOthers: false, alsoFinds: 0 }));
  });

  it("says when the video couldn't be looked inside, and stays at probable", async () => {
    probeResult = new Error("unsupported codec");
    show("V:/lab/rig/cam1/clip.mp4");
    await waitFor(() => expect(screen.getByText(/couldn.t be read: unsupported codec/)).toBeInTheDocument());
    expect(screen.getByText("Probably the same video")).toBeInTheDocument();
  });
});

describe("LocateInspector — nothing to judge", () => {
  it("asks for a selection when there is none, or a folder is selected", () => {
    render(<LocateInspector request={request} selection={{ selected: null, folder: "V:/lab" }} onDecision={() => {}} />);
    expect(screen.getByText(/Select a file to see what it holds/)).toBeInTheDocument();
  });

  it("previews a SLEAP file instead of judging it as a video", () => {
    show("V:/lab/rig/cam1/clip.slp");
    expect(screen.getByTestId("slp-preview")).toHaveTextContent("clip.slp");
    expect(screen.queryByText("Is it the right file?")).toBeNull();
  });

  it("lists the missing videos for Locate All Missing, to check a folder against", () => {
    const folderRequest: LocateRequest = { ...request, kind: "folder", names: ["clip.mp4", "b.mp4"], otherMissing: [STORED, "/mnt/vast/lab/rig/cam3/b.mp4"] };
    render(<LocateInspector request={folderRequest} selection={{ selected: null, folder: "V:/lab" }} onDecision={() => {}} />);
    expect(screen.getByText("Missing videos (2)")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "See what “lab” finds" })).toBeEnabled();
  });
});
