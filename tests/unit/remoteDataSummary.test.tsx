/**
 * PR3b §3b.1 — RemoteDataSummary: per-video visibility summary for a "this
 * window" remote training run. Rendering only here; the real
 * checkVideoVisibility/connectStore wiring is injected via `checkFn` so
 * these tests stay deterministic (no real network/worker calls).
 *
 * `checkFn`/`onResult` are plain functions with manual call-tracking arrays,
 * not `vi.fn()` — this repo's bun-test shim types `vi.fn()`'s return as
 * `Mock<(...args: never[]) => unknown>` (not generic over the real impl), so
 * it isn't assignable to a strictly-typed prop like `typeof checkVideoVisibility`.
 */
import { describe, it, expect, afterEach } from "../bun-test";
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";
import { Labels, Video } from "@talmolab/sleap-io.js";
import { useAppStore } from "@/stores/appStore";
import { useConnectStore } from "@/stores/connectStore";
import { useSleapShareStore } from "@/stores/sleapShareStore";
import type { VideoVisibility } from "@/lib/remoteVisibility";
import { RemoteDataSummary } from "@/components/connect/RemoteDataSummary";

function labelsWithVideos(paths: string[]): Labels {
  return new Labels({
    videos: paths.map((p) => new Video({ filename: p, openBackend: false })),
    skeletons: [],
    labeledFrames: [],
  });
}

function seedWorker(nodeId: string) {
  useConnectStore.setState({
    pairedWorkers: [
      { nodeId, label: "GPU Box", addrs: [], pairedAt: "2024-01-01T00:00:00.000Z" },
    ],
    selectedWorkerId: nodeId,
    connectionStatus: "connected",
    workerMounts: [{ path: "/mnt/data" }],
  });
}

afterEach(() => {
  cleanup();
  useAppStore.setState({ hasChanges: false });
  useSleapShareStore.setState({ activeRemoteUrl: null, activeRemoteHeaders: null });
  useConnectStore.setState({
    pairedWorkers: [],
    selectedWorkerId: null,
    connectionStatus: "disconnected",
    workerMounts: [],
    workerInfo: {},
  });
});

/** Records every call's `videoPaths` arg and resolves with `result`. */
function fixedCheck(result: VideoVisibility[]) {
  const calls: string[][] = [];
  const fn = async (videoPaths: string[]): Promise<VideoVisibility[]> => {
    calls.push(videoPaths);
    return result;
  };
  return { fn, calls };
}

describe("RemoteDataSummary", () => {
  it("renders nothing without a worker or labels", () => {
    const { container } = render(
      <RemoteDataSummary workerId={null} labels={null} onResult={() => {}} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("all visible: uploads labels only + reads videos on worker", async () => {
    seedWorker("w1");
    const labels = labelsWithVideos(["/local/a.mp4"]);
    const { fn: checkFn } = fixedCheck([
      { index: 0, local: "/local/a.mp4", worker: "/mnt/data/a.mp4", visible: true },
    ]);
    render(
      <RemoteDataSummary
        workerId="w1"
        labels={labels}
        inferenceTarget="suggestions"
        onResult={() => {}}
        checkFn={checkFn}
        debounceMs={0}
      />,
    );
    await waitFor(() =>
      expect(screen.getByText(/Uploads labels only \(\.slp\) · reads 1\/1 video on GPU Box/)).toBeInTheDocument(),
    );
    expect(screen.getByText(/Post-training inference \(Suggested frames\): runs on GPU Box across all 1 video/)).toBeInTheDocument();
    expect(screen.queryByText(/Locate/)).toBeNull();
  });

  it("package file (all embedded): summarizes embedded videos cleanly with zero Locate buttons", async () => {
    seedWorker("w1");
    const labels = labelsWithVideos(["labels.slp", "labels.slp", "labels.slp"]);
    const { fn: checkFn } = fixedCheck([
      { index: 0, local: "labels.slp", worker: null, visible: false, embedded: true },
      { index: 1, local: "labels.slp", worker: null, visible: false, embedded: true },
      { index: 2, local: "labels.slp", worker: null, visible: false, embedded: true },
    ]);
    render(
      <RemoteDataSummary
        workerId="w1"
        labels={labels}
        inferenceTarget="suggestions"
        onResult={() => {}}
        checkFn={checkFn}
        debounceMs={0}
      />,
    );
    await waitFor(() =>
      expect(screen.getByText(/Uploads package \(labels \+ embedded frames across 3 videos\)/)).toBeInTheDocument(),
    );
    expect(screen.getByText(/Post-training inference \(Suggested frames\): runs on embedded package frames/)).toBeInTheDocument();
    expect(screen.getByText(/Use copies on GPU Box/)).toBeInTheDocument();
    expect(screen.queryByText("labels.slp")).toBeNull();
    expect(screen.queryByText(/Locate/)).toBeNull();
  });

  it("remote slp.sh package with labels_url worker feature shows direct worker download", async () => {
    seedWorker("w1");
    useConnectStore.setState({
      workerInfo: {
        w1: {
          gpuModel: "RTX",
          gpuMemoryMb: 24000,
          gpuCount: 1,
          cudaVersion: "12.4",
          sleapNnVersion: "0.4.0a0",
          busy: false,
          features: ["shared_folders", "labels_url"],
        },
      },
    });
    useSleapShareStore.setState({ activeRemoteUrl: "https://slp.sh/zxQpuC/labels.slp" });
    const labels = labelsWithVideos(["labels.slp", "labels.slp"]);
    const { fn: checkFn } = fixedCheck([
      { index: 0, local: "labels.slp", worker: null, visible: false, embedded: true },
      { index: 1, local: "labels.slp", worker: null, visible: false, embedded: true },
    ]);
    render(
      <RemoteDataSummary
        workerId="w1"
        labels={labels}
        inferenceTarget="suggestions"
        onResult={() => {}}
        checkFn={checkFn}
        debounceMs={0}
      />,
    );
    await waitFor(() =>
      expect(
        screen.getByText(/GPU Box downloads directly from slp\.sh\/zxQpuC \(2 embedded videos, no browser upload\)/),
      ).toBeInTheDocument(),
    );
    expect(screen.getByText(/Cached on GPU Box/)).toBeInTheDocument();
  });

  it("videos outside the worker's shared folders count as visible, with a note", async () => {
    seedWorker("w1");
    const labels = labelsWithVideos(["/local/a.mp4", "/local/b.mp4"]);
    const { fn: checkFn } = fixedCheck([
      { index: 0, local: "/local/a.mp4", worker: "/mnt/data/a.mp4", visible: true },
      { index: 1, local: "/local/b.mp4", worker: "/raw/b.mp4", visible: true, shared: false },
    ]);
    render(
      <RemoteDataSummary
        workerId="w1"
        labels={labels}
        onResult={() => {}}
        checkFn={checkFn}
        debounceMs={0}
      />,
    );
    await waitFor(() =>
      expect(screen.getByText(/Uploads labels only \(\.slp\) · reads 2\/2 videos on GPU Box/)).toBeInTheDocument(),
    );
    expect(screen.getByText(/1 video is outside the worker's shared folders/)).toBeInTheDocument();
    expect(screen.queryByText(/Locate/)).toBeNull();
  });

  it("some hidden: lists up to 3 basenames with a single Locate button, 'and K more' beyond that", async () => {
    seedWorker("w1");
    const paths = ["/a/v0.mp4", "/a/v1.mp4", "/a/v2.mp4", "/a/v3.mp4", "/a/v4.mp4"];
    const labels = labelsWithVideos(paths);
    const { fn: checkFn } = fixedCheck(
      paths.map((local, index) =>
        index === 0
          ? { index, local, worker: "/mnt/data/v0.mp4", visible: true }
          : { index, local, worker: null, visible: false, reason: "no-location" as const },
      ),
    );
    render(
      <RemoteDataSummary
        workerId="w1"
        labels={labels}
        inferenceTarget="all_videos"
        onResult={() => {}}
        checkFn={checkFn}
        debounceMs={0}
      />,
    );
    await waitFor(() => expect(screen.getByText(/1\/5 external videos found on GPU Box/)).toBeInTheDocument());
    expect(screen.getByText("v1.mp4")).toBeInTheDocument();
    expect(screen.getByText("v2.mp4")).toBeInTheDocument();
    expect(screen.getByText("v3.mp4")).toBeInTheDocument();
    expect(screen.queryByText("v4.mp4")).toBeNull();
    expect(screen.getByText(/and 1 more/)).toBeInTheDocument();
    expect(screen.getAllByText(/Locate videos on GPU Box/).length).toBe(1);
    expect(screen.getByText(/Post-training inference \(All videos\): runs on 1 of 5 videos/)).toBeInTheDocument();
  });

  it("none visible: reflects inference target clearly instead of generic 'Training only'", async () => {
    seedWorker("w1");
    const labels = labelsWithVideos(["/a.mp4"]);
    const { fn: checkFn } = fixedCheck([
      { index: 0, local: "/a.mp4", worker: null, visible: false, reason: "no-location" },
    ]);
    render(
      <RemoteDataSummary
        workerId="w1"
        labels={labels}
        inferenceTarget="nothing"
        onResult={() => {}}
        checkFn={checkFn}
        debounceMs={0}
      />,
    );
    await waitFor(() => expect(screen.getByText(/0\/1 external video found on GPU Box/)).toBeInTheDocument());
    expect(screen.getByText(/Post-training inference: skipped \(set to Nothing\)/)).toBeInTheDocument();
  });

  it("debounces rapid changes into a single check call", async () => {
    seedWorker("w1");
    const { fn: checkFn, calls } = fixedCheck([]);
    const { rerender } = render(
      <RemoteDataSummary
        workerId="w1"
        labels={labelsWithVideos(["/a.mp4"])}
        onResult={() => {}}
        checkFn={checkFn}
        debounceMs={40}
      />,
    );
    rerender(
      <RemoteDataSummary
        workerId="w1"
        labels={labelsWithVideos(["/a.mp4", "/b.mp4"])}
        onResult={() => {}}
        checkFn={checkFn}
        debounceMs={40}
      />,
    );
    await new Promise((r) => setTimeout(r, 90));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(["/a.mp4", "/b.mp4"]);
  });

  it("ignores a stale check result that resolves after a newer one", async () => {
    seedWorker("w1");
    const resolvers: Array<(v: VideoVisibility[]) => void> = [];
    const calls: string[][] = [];
    const checkFn = async (videoPaths: string[]): Promise<VideoVisibility[]> => {
      calls.push(videoPaths);
      return new Promise((resolve) => resolvers.push(resolve));
    };
    const onResultCalls: Array<VideoVisibility[] | null> = [];
    const onResult = (v: VideoVisibility[] | null) => onResultCalls.push(v);
    const { rerender } = render(
      <RemoteDataSummary
        workerId="w1"
        labels={labelsWithVideos(["/a.mp4"])}
        onResult={onResult}
        checkFn={checkFn}
        debounceMs={0}
      />,
    );
    await waitFor(() => expect(calls).toHaveLength(1));
    rerender(
      <RemoteDataSummary
        workerId="w1"
        labels={labelsWithVideos(["/b.mp4"])}
        onResult={onResult}
        checkFn={checkFn}
        debounceMs={0}
      />,
    );
    await waitFor(() => expect(calls).toHaveLength(2));

    const freshResult: VideoVisibility[] = [
      { index: 0, local: "/b.mp4", worker: "/mnt/data/b.mp4", visible: true },
    ];
    const staleResult: VideoVisibility[] = [
      { index: 0, local: "/a.mp4", worker: null, visible: false, reason: "no-location" },
    ];
    // Resolve the NEWER call first, then the stale one — the stale one must
    // never overwrite the fresh result.
    resolvers[1](freshResult);
    await waitFor(() => expect(onResultCalls.at(-1)).toEqual(freshResult));
    resolvers[0](staleResult);
    await new Promise((r) => setTimeout(r, 10));
    expect(onResultCalls.at(-1)).toEqual(freshResult);
  });

  it("Locate on worker adds the inferred path rule and triggers a re-check", async () => {
    seedWorker("w1");
    useConnectStore.setState({
      browseRemoteDir: async () => [{ name: "a.mp4", isDir: false }],
    });
    const labels = labelsWithVideos(["/local/videos/a.mp4"]);
    let visible = false;
    const calls: string[][] = [];
    const checkFn = async (videoPaths: string[]): Promise<VideoVisibility[]> => {
      calls.push(videoPaths);
      return [
        visible
          ? { index: 0, local: "/local/videos/a.mp4", worker: "/mnt/data/a.mp4", visible: true }
          : { index: 0, local: "/local/videos/a.mp4", worker: null, visible: false, reason: "no-location" as const },
      ];
    };
    render(
      <RemoteDataSummary
        workerId="w1"
        labels={labels}
        onResult={() => {}}
        checkFn={checkFn}
        debounceMs={0}
      />,
    );
    await waitFor(() => expect(screen.getByText("Locate on GPU Box…")).toBeInTheDocument());
    fireEvent.click(screen.getByText("Locate on GPU Box…"));

    // Two "a.mp4"s on screen once the browser opens: the hidden-video label
    // in the summary, and the file entry in the RemoteFileBrowser dialog.
    await waitFor(() => expect(screen.getAllByText("a.mp4")).toHaveLength(2));
    fireEvent.click(screen.getAllByText("a.mp4")[1]);
    visible = true; // the re-check after Locate should report it resolved
    fireEvent.click(screen.getByRole("button", { name: "Open" }));

    await waitFor(() => {
      const rules = useConnectStore.getState().pairedWorkers.find((w) => w.nodeId === "w1")?.pathRules ?? [];
      expect(rules).toContainEqual({ local: "/local/videos/a.mp4", worker: "/mnt/data/a.mp4" });
    });
    await waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(2));
  });
});
