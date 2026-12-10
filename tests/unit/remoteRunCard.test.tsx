/**
 * PR3b §3b.4 — RemoteRunCard: the compact "not-live" card shown instead of
 * the full inline monitor while a remote training run is going and the user
 * hasn't clicked Watch Live. Rendering/interaction only here — TrainingPanel
 * owns deciding WHEN to show it (see trainingPanelRemoteRunCard.test.tsx).
 */
import { describe, it, expect, afterEach, vi } from "../bun-test";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { RemoteRunCard } from "@/components/connect/RemoteRunCard";
import type { ModelProgress, PostTrainingInference } from "@/stores/trainingStore";

function model(overrides: Partial<ModelProgress> = {}): ModelProgress {
  return {
    label: "Centroid",
    epoch: 3,
    maxEpochs: 10,
    loss: 0.1234,
    valLoss: null,
    bestValLoss: null,
    status: "running",
    epochSamples: [],
    batchSamples: [],
    epochSize: 1,
    lastBatchNumber: 0,
    metrics: { meanEpochTimeSec: null, etaNext10Min: null, epochsInPlateau: 0, inPlateau: false, bestValEpoch: null },
    epochStartedAt: null,
    plateauPatience: null,
    plateauMinDelta: null,
    runDir: null,
    ...overrides,
  };
}

afterEach(cleanup);

describe("RemoteRunCard", () => {
  it("shows the worker label and connected status", () => {
    render(
      <RemoteRunCard
        workerLabel="GPU Box"
        connectionStatus="connected"
        activeTransport="ws"
        startedAt={Date.now()}
        models={[model()]}
        currentModelIndex={0}
        postTrainingInference={null}
        onToggleExpanded={() => {}}
        onOpenLossChart={() => {}}
        onOpenConnect={() => {}}
      />,
    );
    expect(screen.getByText("GPU Box")).toBeInTheDocument();
    expect(screen.getByText(/via local network/i)).toBeInTheDocument();
  });

  it("renders a live download progress bar when remoteDownload is active", () => {
    render(
      <RemoteRunCard
        workerLabel="GPU Box"
        connectionStatus="connected"
        activeTransport="ws"
        startedAt={Date.now()}
        models={[model()]}
        currentModelIndex={0}
        remoteDownload={{
          phase: "downloading",
          source: "slp.sh/zxQpuC/labels.slp",
          downloadedLabel: "1.20 GB",
          totalLabel: "4.69 GB",
          percent: 25,
        }}
        postTrainingInference={null}
        onToggleExpanded={() => {}}
        onOpenLossChart={() => {}}
        onOpenConnect={() => {}}
      />,
    );
    expect(screen.getByText(/Downloading slp\.sh\/zxQpuC\/labels\.slp to worker/)).toBeInTheDocument();
    expect(screen.getByText("1.20 GB / 4.69 GB (25%)")).toBeInTheDocument();
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "25");
  });

  it("shows Reconnecting… when the connection drops mid-run", () => {
    render(
      <RemoteRunCard
        workerLabel="GPU Box"
        connectionStatus="reconnecting"
        activeTransport="ws"
        startedAt={Date.now()}
        models={[model()]}
        currentModelIndex={0}
        postTrainingInference={null}
        onToggleExpanded={() => {}}
        onOpenLossChart={() => {}}
        onOpenConnect={() => {}}
      />,
    );
    expect(screen.getByText(/Reconnecting…/)).toBeInTheDocument();
  });

  it("renders a row per model with epoch/maxEpochs and loss", () => {
    render(
      <RemoteRunCard
        workerLabel="GPU Box"
        connectionStatus="connected"
        activeTransport="ws"
        startedAt={Date.now()}
        models={[
          model({ label: "Centroid", status: "completed", epoch: 10, maxEpochs: 10, loss: 0.05 }),
          model({ label: "Centered Instance", status: "running", epoch: 2, maxEpochs: 10, loss: 0.2 }),
        ]}
        currentModelIndex={1}
        postTrainingInference={null}
        onToggleExpanded={() => {}}
        onOpenLossChart={() => {}}
        onOpenConnect={() => {}}
      />,
    );
    expect(screen.getByText("Centroid")).toBeInTheDocument();
    expect(screen.getByText(/10\/10/)).toBeInTheDocument();
    expect(screen.getByText("Centered Instance")).toBeInTheDocument();
    expect(screen.getByText(/2\/10/)).toBeInTheDocument();
    expect(screen.getByText(/loss 0\.2000/)).toBeInTheDocument();
  });

  it("shows a running inference row", () => {
    const pti: PostTrainingInference = {
      status: "running",
      message: null,
      pendingMerge: null,
      merged: false,
    };
    render(
      <RemoteRunCard
        workerLabel="GPU Box"
        connectionStatus="connected"
        activeTransport="ws"
        startedAt={Date.now()}
        models={[model({ status: "completed" })]}
        currentModelIndex={1}
        postTrainingInference={pti}
        onToggleExpanded={() => {}}
        onOpenLossChart={() => {}}
        onOpenConnect={() => {}}
      />,
    );
    expect(screen.getByText(/Running inference on the worker/)).toBeInTheDocument();
  });

  it("includes the worker label in the 'can close SLEAP' note", () => {
    render(
      <RemoteRunCard
        workerLabel="GPU Box"
        connectionStatus="connected"
        activeTransport="ws"
        startedAt={Date.now()}
        models={[model()]}
        currentModelIndex={0}
        postTrainingInference={null}
        onToggleExpanded={() => {}}
        onOpenLossChart={() => {}}
        onOpenConnect={() => {}}
      />,
    );
    expect(screen.getByText(/Runs on GPU Box/)).toBeInTheDocument();
    expect(screen.getByText(/you'll be notified when it finishes/)).toBeInTheDocument();
  });

  it("wires Show Logs & Progress, Loss Chart, and Connect Window actions", () => {
    const onToggleExpanded = vi.fn();
    const onOpenLossChart = vi.fn();
    const onOpenConnect = vi.fn();
    render(
      <RemoteRunCard
        workerLabel="GPU Box"
        connectionStatus="connected"
        activeTransport="ws"
        startedAt={Date.now()}
        models={[model()]}
        currentModelIndex={0}
        postTrainingInference={null}
        onToggleExpanded={onToggleExpanded}
        onOpenLossChart={onOpenLossChart}
        onOpenConnect={onOpenConnect}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Show Logs & Progress/ }));
    expect(onToggleExpanded).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: /Loss Chart/ }));
    expect(onOpenLossChart).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: /Connect Window/ }));
    expect(onOpenConnect).toHaveBeenCalledTimes(1);
  });
});
