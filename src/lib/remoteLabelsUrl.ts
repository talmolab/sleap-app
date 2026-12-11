/**
 * Eligibility and display helpers for direct worker URL fetch (`TrainJobSpec.labels_url`).
 *
 * When a public, self-contained `.pkg.slp` (or video-less `.slp`) was opened
 * from a safe `https://` URL such as SLEAP Share (`slp.sh`) and has no unsaved
 * local edits, a worker advertising `"labels_url"` can stream the file straight
 * to its local cache instead of bouncing gigabytes through browser memory.
 *
 * Security invariants:
 * - Enforces `isSafeRemoteUrl()` AND HTTPS-only (`https:`).
 * - Restricts hosts to the worker's default `labels_url` allowlist
 *   (`sleap_connect/protocol_v1/labels_fetch.py`: `slp.sh`, `data.slp.sh`,
 *   `staging.slp.sh`, `staging-data.slp.sh`, `*.r2.cloudflarestorage.com`) so
 *   other HTTPS hosts such as `raw.githubusercontent.com` fall back cleanly to
 *   uploading instead of failing at `jobs.submit`.
 * - Disables direct `labels_url` when the dataset requires private auth headers
 *   (`activeRemoteHeaders` present) so account-wide `slp.sh` Bearer tokens are
 *   NEVER forwarded to workers!
 *
 * Also falls back to uploading (a 2.x copy) when the file is in SLP format 3.0
 * and the worker's sleap-nn can't read it.
 */
import type { VideoVisibility } from "@/lib/remoteVisibility";
import { detectSleapShareUrl } from "@/lib/sleapShare/config";
import { isSafeRemoteUrl } from "@/lib/urlOpen";

export const WORKER_LABELS_URL_FEATURE = "labels_url";

/**
 * Default host allowlist for direct worker `labels_url` downloads, kept in
 * lockstep with `DEFAULT_ALLOWED_LABELS_DOMAINS` in `sleap-connect`'s
 * `sleap_connect/protocol_v1/labels_fetch.py`.
 */
export const ALLOWED_REMOTE_LABELS_HOSTS: readonly string[] = [
  "slp.sh",
  "data.slp.sh",
  "staging.slp.sh",
  "staging-data.slp.sh",
  "*.r2.cloudflarestorage.com",
];

/** True when `hostname` matches `sleap-connect`'s default `labels_url` allowlist. */
export function isAllowedRemoteLabelsHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  if (!host) return false;
  for (const pat of ALLOWED_REMOTE_LABELS_HOSTS) {
    const p = pat.toLowerCase().replace(/\.+$/, "");
    if (p.startsWith("*.")) {
      const suffix = p.slice(1); // ".r2.cloudflarestorage.com"
      if (host.endsWith(suffix) && host.length > suffix.length) {
        return true;
      }
    } else if (host === p) {
      return true;
    }
  }
  return false;
}

export type RemoteLabelsUrlDecision =
  | { eligible: true; url: string; displayLabel: string }
  | {
      eligible: false;
      reason:
        | "no-url"
        | "unsafe-url"
        | "host-not-allowed"
        | "private-auth"
        | "unsaved-edits"
        | "worker-unsupported"
        | "worker-slp3"
        | "external-videos";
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

function hasPrivateAuthHeaders(headers: Record<string, string> | null | undefined): boolean {
  if (!headers) return false;
  return Object.entries(headers).some(
    ([k, v]) => k.trim().length > 0 && typeof v === "string" && v.trim().length > 0,
  );
}

export function canUseRemoteLabelsUrl(opts: {
  activeRemoteUrl: string | null | undefined;
  activeRemoteHeaders?: Record<string, string> | null;
  hasChanges: boolean;
  workerFeatures?: readonly string[] | null;
  visibility: readonly VideoVisibility[];
  /** The file is in SLP format 3.0 and the worker's sleap-nn can't read it (or its version is unknown). */
  workerCantReadSlp3?: boolean;
}): RemoteLabelsUrlDecision {
  const rawUrl = opts.activeRemoteUrl?.trim();
  if (!rawUrl) return { eligible: false, reason: "no-url" };

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { eligible: false, reason: "no-url" };
  }
  if (parsed.protocol !== "https:" || !isSafeRemoteUrl(rawUrl, { allowLocalhost: false })) {
    return { eligible: false, reason: "unsafe-url" };
  }

  const displayLabel = formatRemoteUrlLabel(rawUrl);

  if (!isAllowedRemoteLabelsHost(parsed.hostname)) {
    return { eligible: false, reason: "host-not-allowed", displayLabel };
  }

  // Never forward account-wide SLEAP Share Bearer tokens or auth headers to workers.
  if (hasPrivateAuthHeaders(opts.activeRemoteHeaders)) {
    return { eligible: false, reason: "private-auth", displayLabel };
  }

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

  if (opts.workerCantReadSlp3) {
    return { eligible: false, reason: "worker-slp3", displayLabel };
  }

  return { eligible: true, url: rawUrl, displayLabel };
}
