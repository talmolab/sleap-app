import { describe, it, expect } from "../bun-test";
import { parseDownloadLogLine } from "@/lib/remoteDownloadProgress";
import { initialJobStream, reduceJobEvents } from "@/lib/jobStream";

describe("parseDownloadLogLine", () => {
  it("parses start, determinate progress, completion, and cache-hit log lines", () => {
    const start = parseDownloadLogLine(
      "[sleap-connect] Downloading labels from slp.sh/zxQpuC/labels.slp (4.69 GB)...",
      null,
    );
    expect(start).toEqual({
      phase: "downloading",
      source: "slp.sh/zxQpuC/labels.slp",
      downloadedLabel: "0 B",
      totalLabel: "4.69 GB",
      percent: 0,
    });

    const mid = parseDownloadLogLine(
      "[sleap-connect] Downloading labels: 512.0 MB / 4.69 GB (11%)",
      start,
    );
    expect(mid).toEqual({
      phase: "downloading",
      source: "slp.sh/zxQpuC/labels.slp",
      downloadedLabel: "512.0 MB",
      totalLabel: "4.69 GB",
      percent: 11,
    });

    const done = parseDownloadLogLine("[sleap-connect] Downloaded labels (4.69 GB)", mid);
    expect(done).toEqual({
      phase: "done",
      source: "slp.sh/zxQpuC/labels.slp",
      downloadedLabel: "4.69 GB",
      totalLabel: "4.69 GB",
      percent: 100,
    });

    const cached = parseDownloadLogLine(
      "[sleap-connect] Using cached labels from slp.sh/zxQpuC/labels.slp (4.69 GB)",
      null,
    );
    expect(cached).toEqual({
      phase: "cached",
      source: "slp.sh/zxQpuC/labels.slp",
      downloadedLabel: "4.69 GB",
      totalLabel: "4.69 GB",
      percent: 100,
    });
  });

  it("handles indeterminate downloads and ignores non-download log lines", () => {
    const start = parseDownloadLogLine(
      "[sleap-connect] Downloading labels from example.org/a.slp...",
      null,
    );
    expect(start).toMatchObject({ phase: "downloading", percent: null, totalLabel: null });

    const mid = parseDownloadLogLine("[sleap-connect] Downloading labels: 40.0 MB", start);
    expect(mid).toMatchObject({ phase: "downloading", downloadedLabel: "40.0 MB", percent: null });

    expect(parseDownloadLogLine("Epoch 1/200", mid)).toBe(mid);
  });

  it("reduces download progress in jobStream and clears it once training telemetry arrives", () => {
    let s = initialJobStream("Centroid");
    s = reduceJobEvents(s, [
      {
        seq: 1,
        topic: "job.log",
        data: { line: "[sleap-connect] Downloading labels from slp.sh/zxQpuC/labels.slp (4.69 GB)..." },
      },
      {
        seq: 2,
        topic: "job.log",
        data: { line: "[sleap-connect] Downloading labels: 1.20 GB / 4.69 GB (25%)" },
      },
    ]);
    expect(s.download).toEqual({
      phase: "downloading",
      source: "slp.sh/zxQpuC/labels.slp",
      downloadedLabel: "1.20 GB",
      totalLabel: "4.69 GB",
      percent: 25,
    });

    s = reduceJobEvents(s, [
      {
        seq: 3,
        topic: "job.metric",
        data: { total_epochs: 100, train_loss: 0.42 },
      },
    ]);
    expect(s.download).toBeNull();
  });
});
