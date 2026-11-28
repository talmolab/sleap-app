/**
 * Eligibility and display helpers for direct worker URL fetch (`TrainJobSpec.labels_url`).
 *
 * When a self-contained `.pkg.slp` (or video-less `.slp`) was opened from a
 * remote HTTP(S) URL such as SLEAP Share (`slp.sh`) and has no unsaved local
 * edits, a worker advertising `"labels_url"` can stream the file straight to
 * its local cache (`<runs_dir>/_url_cache/`) instead of bouncing gigabytes
 * through browser memory and base64 JSON.
 */
import type { VideoVisibility } from "@/lib/remoteVisibility";
import { detectSleapShareUrl } from "@/lib/sleapShare/config";

export const WORKER_LABELS_URL_FEATURE = "labels_url";

export type RemoteLabelsUrlDecision =
  | { eligible: true; url: string; displayLabel: string }
  | {
      eligible: false;
      reason: "no-url" | "unsaved-edits" | "worker-unsupported" | "external-videos";
      displayLabel?: string;
    };

/** Human-friendly URL label without query/token secrets (e.g. `slp.sh/zxQpuC`). */
export function formatRemoteUrlLabel(url: string): string {
  const share = detectSleapShareUrl(url);
  if (share) {
    try {
      const host = new URL(share.origin).host;
      return `${host}/${share.shortcode}`;
    } catch {
      return `slp.sh/${share.shortcode}`;
    }
  }
  try {
    const parsed = new URL(url);
    const path = parsed.pathname && parsed.pathname !== "/" ? parsed.pathname : "";
    return `${parsed.host}${path}`;
  } catch {
    return url;
  }
}

export function canUseRemoteLabelsUrl(opts: {
  activeRemoteUrl: string | null | undefined;
  hasChanges: boolean;
  workerFeatures?: readonly string[] | null;
  visibility: readonly VideoVisibility[];
}): RemoteLabelsUrlDecision {
  const rawUrl = opts.activeRemoteUrl?.trim();
  if (!rawUrl) return { eligible: false, reason: "no-url" };

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { eligible: false, reason: "no-url" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { eligible: false, reason: "no-url" };
  }

  const displayLabel = formatRemoteUrlLabel(rawUrl);

  // Only self-contained packages (all videos embedded, or no videos) can be
  // fetched directly by the worker without path-mapping external media.
  if (opts.visibility.some((v) => !v.embedded)) {
    return { eligible: false, reason: "external-videos", displayLabel };
  }

  if (opts.hasChanges) {
    return { eligible: false, reason: "unsaved-edits", displayLabel };
  }

  if (!opts.workerFeatures?.includes(WORKER_LABELS_URL_FEATURE)) {
    return { eligible: false, reason: "worker-unsupported", displayLabel };
  }

  return { eligible: true, url: rawUrl, displayLabel };
}
