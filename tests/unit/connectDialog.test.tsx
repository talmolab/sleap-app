/**
 * PR4b §4b.2 — ConnectDialog shell: opens from the `connectWindowOpen` flag,
 * refreshes every paired worker's info on open, releases idle managed
 * connections on close, links to the Remote Compute docs from the header, and
 * surfaces the copyable uvx worker launch command in the empty state.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from "../bun-test";
import { render, screen, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { useConnectStore, type PairedWorker } from "@/stores/connectStore";
import { getDocsUrl } from "@/lib/docsUrl";

const openExternal = vi.fn(async () => {});
vi.mock("@/lib/openExternal", () => ({ openExternal }));

const WORKER_A: PairedWorker = {
  nodeId: "node-a",
  label: "Lab GPU",
  addrs: ["ws://a:1"],
  pairedAt: "2026-09-27T00:00:00Z",
};
const WORKER_B: PairedWorker = {
  nodeId: "node-b",
  label: "Desktop",
  addrs: ["ws://b:1"],
  pairedAt: "2026-09-27T00:00:00Z",
};

function resetConnectStore() {
  openExternal.mockClear();
  useConnectStore.setState({
    pairedWorkers: [],
    selectedWorkerId: null,
    connections: {},
    workerErrors: {},
    workerInfo: {},
    refreshWorkerInfo: async () => {},
    releaseIdleConnections: () => {},
    // The picked worker mounts WorkerJobs (§4b.4), which calls listJobs —
    // stub it so these shell-only tests never attempt a real dial.
    listJobs: async () => [],
  });
}

beforeEach(resetConnectStore);
afterEach(cleanup);

describe("ConnectDialog", () => {
  it("renders nothing of its content while closed", async () => {
    const { ConnectDialog } = await import("@/components/connect/ConnectDialog");
    render(<ConnectDialog open={false} onOpenChange={() => {}} />);
    expect(screen.queryByText("Connect")).not.toBeInTheDocument();
  });

  it("opens from the store flag, showing the header and paired workers", async () => {
    const { ConnectDialog } = await import("@/components/connect/ConnectDialog");
    useConnectStore.setState({ pairedWorkers: [WORKER_A, WORKER_B] });
    render(<ConnectDialog open onOpenChange={() => {}} />);
    expect(screen.getByText("Connect")).toBeInTheDocument();
    expect(screen.getByText("Your workers and the jobs on them")).toBeInTheDocument();
    // "Lab GPU" appears twice once selected (left-column card + right-pane header).
    expect(screen.getAllByText("Lab GPU").length).toBeGreaterThan(0);
    expect(screen.getByText("Desktop")).toBeInTheDocument();
  });

  it("refreshes every paired worker's info in parallel on open", async () => {
    const { ConnectDialog } = await import("@/components/connect/ConnectDialog");
    const refreshed: string[] = [];
    useConnectStore.setState({
      pairedWorkers: [WORKER_A, WORKER_B],
      refreshWorkerInfo: async (id: string) => {
        refreshed.push(id);
      },
    });
    render(<ConnectDialog open onOpenChange={() => {}} />);
    await waitFor(() => expect(refreshed.sort()).toEqual(["node-a", "node-b"]));
  });

  it("Refresh re-fetches every paired worker's info and the picked worker's jobs (Jobs tab + queue)", async () => {
    const { ConnectDialog } = await import("@/components/connect/ConnectDialog");
    const refreshed: string[] = [];
    const listed: string[] = [];
    useConnectStore.setState({
      pairedWorkers: [WORKER_A, WORKER_B],
      refreshWorkerInfo: async (id: string) => {
        refreshed.push(id);
      },
      listJobs: async (id: string) => {
        listed.push(id);
        return [];
      },
    });
    render(<ConnectDialog open onOpenChange={() => {}} />);
    await waitFor(() => expect(refreshed.length).toBe(2));
    // The Jobs tab and the sidebar queue each list the picked worker's jobs.
    await waitFor(() => expect(listed).toEqual(["node-a", "node-a"]));

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));

    await waitFor(() => expect(refreshed.sort()).toEqual(["node-a", "node-a", "node-b", "node-b"]));
    await waitFor(() => expect(listed).toEqual(["node-a", "node-a", "node-a", "node-a"]));
  });

  it("shows the picked worker's queue in the sidebar, and a card click opens that run in Jobs", async () => {
    const { ConnectDialog } = await import("@/components/connect/ConnectDialog");
    useConnectStore.setState({
      pairedWorkers: [WORKER_A],
      listJobs: async () => [
        {
          jobId: "j1",
          state: "running",
          createdAt: "2026-10-01T00:00:00.000Z",
          queuePosition: null,
          kind: "train" as const,
          modelTypes: ["centroid"],
          run: { id: "run_q", index: 0, count: 1 },
        },
      ],
    });
    render(<ConnectDialog open onOpenChange={() => {}} />);
    await waitFor(() => expect(screen.getByText(/Queue on Lab GPU/i)).toBeInTheDocument());
    // Radix tabs switch on mousedown.
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Data access" }), { button: 0 });
    await waitFor(() =>
      expect(screen.getByRole("tab", { name: "Data access" })).toHaveAttribute("data-state", "active"),
    );
    const card = await screen.findByRole("button", { name: /open in Jobs/ });
    fireEvent.click(card);
    await waitFor(() => expect(screen.getByRole("tab", { name: "Jobs" })).toHaveAttribute("data-state", "active"));
  });

  it("shows the picked worker's label as the right-pane header", async () => {
    const { ConnectDialog } = await import("@/components/connect/ConnectDialog");
    useConnectStore.setState({ pairedWorkers: [WORKER_A], selectedWorkerId: "node-a" });
    render(<ConnectDialog open onOpenChange={() => {}} />);
    expect(screen.getAllByText("Lab GPU").length).toBeGreaterThan(0);
  });

  it("links to Remote Compute docs from the header, and the empty state's Add Worker opens the quick-start window", async () => {
    const { ConnectDialog } = await import("@/components/connect/ConnectDialog");
    const { WORKER_UVX_COMMAND } = await import("@/components/connect/PairWorkerForm");
    render(<ConnectDialog open onOpenChange={() => {}} />);

    const expectedUrl = `${getDocsUrl()}guides/remote-compute/`;
    expect(screen.getByText("Add a worker to see its jobs here.")).toBeInTheDocument();
    const headerDocs = screen.getByRole("link", { name: /Docs/i });
    expect(headerDocs).toHaveAttribute("href", expectedUrl);
    fireEvent.click(headerDocs);
    expect(openExternal).toHaveBeenCalledWith(expectedUrl);

    expect(screen.queryByTestId("worker-quick-start")).not.toBeInTheDocument();
    // The list's header has one too; the empty state's is the last.
    fireEvent.click(screen.getAllByRole("button", { name: "+ Add Worker" }).at(-1)!);
    const window_ = await screen.findByTestId("add-worker-dialog");
    // SLEAP's code is appended once the invite session is ready.
    expect(within(window_).getByTestId("worker-uvx-command").textContent).toStartWith(WORKER_UVX_COMMAND);
    expect(within(window_).getByRole("link", { name: /Docs/i })).toHaveAttribute("href", expectedUrl);
  });

  it("closing (via the header close button) calls onOpenChange(false) and releases idle connections", async () => {
    const { ConnectDialog } = await import("@/components/connect/ConnectDialog");
    const releaseIdleConnections = vi.fn();
    useConnectStore.setState({ pairedWorkers: [WORKER_A], releaseIdleConnections });
    // `vi.fn()` can't satisfy a strictly-typed `(open: boolean) => void` prop
    // (same limitation noted in hiddenVideosDialog.test.tsx) — track manually.
    const calls: boolean[] = [];
    render(<ConnectDialog open onOpenChange={(next) => calls.push(next)} />);

    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    expect(calls).toEqual([false]);
    expect(releaseIdleConnections).toHaveBeenCalledTimes(1);
  });
});
