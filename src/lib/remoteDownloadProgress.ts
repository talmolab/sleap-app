/**
 * Parses `[sleap-connect]` labels-download progress lines emitted by
 * `sleap_connect/protocol_v1/labels_fetch.py` over `job.log` so both
 * `TrainingPanel` (`trainingStore`) and `JobViewerDialog` (`jobStream`) can
 * display a real progress bar instead of raw log lines alone.
 */

export interface RemoteDownloadProgress {
  phase: "downloading" | "cached" | "done";
  /** Sanitized source (e.g. `slp.sh/zxQpuC/labels.slp`), when known. */
  source: string | null;
  /** Human-readable bytes transferred (e.g. `412.0 MB`), when known. */
  downloadedLabel: string | null;
  /** Human-readable total size (e.g. `4.69 GB`), when known. */
  totalLabel: string | null;
  /** 0..100 when total size is known; `null` while indeterminate. */
  percent: number | null;
}

const PREFIX = "[sleap-connect] ";

// "[sleap-connect] Downloading labels from slp.sh/zxQpuC/labels.slp (4.69 GB)..."
const START_RE = /^Downloading labels from (\S+?)(?: \(([^)]+)\))?\.\.\.$/;
// "[sleap-connect] Downloading labels: 412.0 MB / 4.69 GB (9%)"
const PROGRESS_TOTAL_RE = /^Downloading labels: (.+?) \/ (.+?) \((\d+)%\)$/;
// "[sleap-connect] Downloading labels: 412.0 MB"
const PROGRESS_OPEN_RE = /^Downloading labels: (.+)$/;
// "[sleap-connect] Downloaded labels (4.69 GB)"
const DONE_RE = /^Downloaded labels \(([^)]+)\)$/;
// "[sleap-connect] Using cached labels from slp.sh/zxQpuC/labels.slp (4.69 GB)"
const CACHED_RE = /^Using cached labels from (\S+) \(([^)]+)\)$/;

/**
 * Fold a single `job.log` line into the current `RemoteDownloadProgress`.
 * Returns `prev` unchanged when `line` is not a download progress line.
 */
export function parseDownloadLogLine(
  line: string,
  prev: RemoteDownloadProgress | null,
): RemoteDownloadProgress | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith(PREFIX)) return prev;
  const body = trimmed.slice(PREFIX.length);

  let m = START_RE.exec(body);
  if (m) {
    const [, source, totalLabel] = m;
    return {
      phase: "downloading",
      source: source || prev?.source || null,
      downloadedLabel: "0 B",
      totalLabel: totalLabel ?? null,
      percent: totalLabel ? 0 : null,
    };
  }

  m = PROGRESS_TOTAL_RE.exec(body);
  if (m) {
    const [, downloadedLabel, totalLabel, pctStr] = m;
    const pct = Math.max(0, Math.min(100, Number(pctStr)));
    return {
      phase: "downloading",
      source: prev?.source ?? null,
      downloadedLabel,
      totalLabel,
      percent: Number.isFinite(pct) ? pct : null,
    };
  }

  m = PROGRESS_OPEN_RE.exec(body);
  if (m) {
    return {
      phase: "downloading",
      source: prev?.source ?? null,
      downloadedLabel: m[1],
      totalLabel: prev?.totalLabel ?? null,
      percent: null,
    };
  }

  m = DONE_RE.exec(body);
  if (m) {
    return {
      phase: "done",
      source: prev?.source ?? null,
      downloadedLabel: m[1],
      totalLabel: m[1],
      percent: 100,
    };
  }

  m = CACHED_RE.exec(body);
  if (m) {
    return {
      phase: "cached",
      source: m[1],
      downloadedLabel: m[2],
      totalLabel: m[2],
      percent: 100,
    };
  }

  return prev;
}
