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

const openFix = () => fireEvent.click(screen.getByRole("button", { name: /^Path fix:/ }));

describe("LocateInspector — a video that matches", () => {
  it("says so in a line, and keeps the full list of checks one click away", async () => {
    show("V:/lab/rig/cam1/clip.mp4");
    await waitFor(() => expect(screen.getByText("Looks like the same video")).toBeInTheDocument());
    expect(screen.getByText("Same name, length, frame size and folder names as in the project.")).toBeInTheDocument();
    // Not all at once.
    expect(screen.queryByText("1,100 frames, as in the project")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "What was checked" }));
    expect(screen.getByText("1,100 frames, as in the project")).toBeInTheDocument();
    expect(screen.getByText("384 × 384, as in the project")).toBeInTheDocument();
    expect(screen.getByText("Same last 3 folders (lab/rig/cam1)")).toBeInTheDocument();
  });

  it("lists the other missing videos that moved the same way, found or not", async () => {
    show("V:/lab/rig/cam1/clip.mp4");
    const list = screen.getByRole("list", { name: "The other missing videos, where the same move puts them" });
    await waitFor(() => expect(within(list).getAllByLabelText("Found")).toHaveLength(1));
    expect(within(list).getAllByLabelText("Not there")).toHaveLength(1);
    // Where each would be, not just its name: two of them can share one.
    expect(within(list).getByText("V:\\lab\\rig\\cam2\\clip.mp4")).toBeInTheDocument();
    expect(screen.getByText("1 of 2 found too, moved the same way as this file.")).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Locate it too" })).toBeChecked();
    // The one stored under another root is out of reach, not counted as missing.
    expect(screen.getByText("1 more is stored somewhere else.")).toBeInTheDocument();
  });

  it("keeps the path fix itself folded, with what it replaces and whether to remember it", async () => {
    show("V:/lab/rig/cam1/clip.mp4");
    expect(screen.getByRole("button", { name: "Path fix: /mnt/vast → V:\\" })).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("path-change-old")).toBeNull();
    openFix();
    expect(screen.getByTestId("path-change-old")).toHaveTextContent("/mnt/vast");
    expect(screen.getByTestId("path-change-new")).toHaveTextContent("V:\\");
    expect(screen.getByRole("checkbox", { name: /Remember on this computer/ })).toBeChecked();
  });

  it("reports the decision: the fix, carried to the others and remembered unless unticked", async () => {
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
    fireEvent.click(screen.getByRole("checkbox", { name: "Locate it too" }));
    await waitFor(() => expect(decisions.at(-1)?.applyToOthers).toBe(false));
    // Nothing else is located then, so nothing else is promised.
    expect(decisions.at(-1)?.alsoFinds).toBe(0);
    openFix();
    fireEvent.click(screen.getByRole("checkbox", { name: /Remember on this computer/ }));
    await waitFor(() => expect(decisions.at(-1)?.remember).toBe(false));
  });

  it("takes an edited fix only while it still leads to the file selected", async () => {
    const decisions = show("V:/lab/rig/cam1/clip.mp4");
    openFix();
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

  it("says nothing of other videos when there are none, or none moved this way", async () => {
    show("V:/lab/rig/cam1/clip.mp4", { ...request, otherMissing: [] });
    await waitFor(() => expect(screen.getByText("Looks like the same video")).toBeInTheDocument());
    expect(screen.queryByText(/other missing video/i)).toBeNull();
    cleanup();
    show("V:/lab/rig/cam1/clip.mp4", { ...request, otherMissing: ["/home/x/elsewhere.mp4"] });
    await waitFor(() => expect(screen.getByText("Looks like the same video")).toBeInTheDocument());
    expect(screen.queryByRole("list", { name: /other missing videos/ })).toBeNull();
    expect(screen.queryByRole("checkbox", { name: /Locate/ })).toBeNull();
  });

  it("draws many other videos as the tree they form", async () => {
    const many = Array.from({ length: 8 }, (_, i) => `/mnt/vast/lab/rig/cam${i + 2}/clip.mp4`);
    show("V:/lab/rig/cam1/clip.mp4", { ...request, otherMissing: many });
    const list = screen.getByRole("list", { name: "The other missing videos, where the same move puts them" });
    // Folders once each, not a path per video.
    await waitFor(() => expect(within(list).getByText("lab/rig")).toBeInTheDocument());
    expect(within(list).getByText("cam9")).toBeInTheDocument();
    expect(within(list).queryByText("V:\\lab\\rig\\cam2\\clip.mp4")).toBeNull();
  });
});

describe("LocateInspector — a file that isn't it", () => {
  it("calls a video of another length a different video, says why, and carries nothing over unless asked", async () => {
    probeResult = { frames: 3, width: 384, height: 384, poster: null };
    const decisions = show("V:/lab/rig/cam1/clip.mp4");
    await waitFor(() => expect(screen.getByText("Looks like a different video")).toBeInTheDocument());
    // What speaks against it is said outright, not folded away.
    expect(screen.getByText("3 frames (the project has 1,100)")).toBeInTheDocument();
    await waitFor(() => expect(decisions.at(-1)).toMatchObject({ applyToOthers: false, remember: false }));
    await waitFor(() => expect(screen.getByRole("checkbox", { name: "Locate it too" })).not.toBeChecked());
    openFix();
    expect(screen.getByRole("checkbox", { name: /Remember on this computer/ })).not.toBeChecked();
    // The user can still ask for it.
    fireEvent.click(screen.getByRole("checkbox", { name: /Remember on this computer/ }));
    await waitFor(() => expect(decisions.at(-1)?.remember).toBe(true));
  });

  it("says a renamed file tells nothing about the others", async () => {
    const decisions = show("V:/lab/rig/cam1/take3.mp4");
    expect(screen.getByText(/another name than the project.s, so the other 3 missing videos aren.t looked for/)).toBeInTheDocument();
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
    expect(screen.getByText(/Select a file to see it/)).toBeInTheDocument();
  });

  it("previews a SLEAP file instead of judging it as a video", () => {
    show("V:/lab/rig/cam1/clip.slp");
    expect(screen.getByTestId("slp-preview")).toHaveTextContent("can stand in for a video when it holds the frames");
    expect(screen.queryByRole("region", { name: "Is it the right file?" })).toBeNull();
  });

  it("lists the missing videos for Locate All Missing, to check a folder against", () => {
    const folderRequest: LocateRequest = { ...request, kind: "folder", names: ["clip.mp4", "b.mp4"], otherMissing: [STORED, "/mnt/vast/lab/rig/cam3/b.mp4"] };
    render(<LocateInspector request={folderRequest} selection={{ selected: null, folder: "V:/lab" }} onDecision={() => {}} />);
    expect(screen.getByText("Missing videos (2)")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "See what “lab” finds" })).toBeEnabled();
  });
});
