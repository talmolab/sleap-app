/**
 * Pure badge and idle-nudge helpers for worker cards (`WorkerList`,
 * `ConnectPanel`, `ConnectDialog`), driven by `worker.info.lifecycle` and live
 * QUIC multipath status (`ConnectionPathInfo`).
 */
import type { WorkerInfo } from "@/lib/protocolV1/client";
import type { ConnectionPathInfo } from "@/lib/protocolV1/relayGuard";
import type { TransportKind } from "@/lib/protocolV1/transport";

export interface WorkerBadge {
  label: string;
  tone: "neutral" | "direct" | "relayed";
  title?: string;
}

/**
 * Badges for what the worker can do that matters before a job: its GPU's
 * compute capability (`sm 8.9`) and whether it's logged in to Hugging Face
 * (gated pretrained models). Badges, not the specs line: a long line is cut
 * off in the worker list, and HF ✗ is something to act on. Empty when the
 * worker doesn't report them (older workers, no NVIDIA GPU).
 */
export function workerCapabilityBadges(info: WorkerInfo | undefined): WorkerBadge[] {
  if (!info) return [];
  const badges: WorkerBadge[] = [];
  if (info.gpuComputeCapability) {
    badges.push({
      label: `sm ${info.gpuComputeCapability}`,
      tone: "neutral",
      title: `GPU compute capability ${info.gpuComputeCapability}`,
    });
  }
  if (info.hfLoggedIn === true) {
    badges.push({
      label: "HF ✓",
      tone: "direct",
      title: "Logged in to Hugging Face: gated pretrained models can download",
    });
  } else if (info.hfLoggedIn === false) {
    badges.push({
      label: "HF ✗",
      tone: "relayed",
      title:
        "Not logged in to Hugging Face: gated pretrained models (e.g. DINOv3) won't download. Run `hf auth login` on the worker.",
    });
  }
  return badges;
}

/** Concise lifecycle badge (`Desktop` / `Session` / `Until jobs done` / `Background` / `Always-on` / `Ephemeral`). */
export function workerLifecycleBadge(
  info: WorkerInfo | undefined,
  ephemeralFlag?: boolean,
): WorkerBadge | null {
  const lc = info?.lifecycle;
  if (lc) {
    if (lc.mode === "managed") {
      return {
        label: "Desktop",
        tone: "neutral",
        title: "Managed by SLEAP Desktop — stops when SLEAP closes",
      };
    }
    if (lc.mode === "ephemeral") {
      return {
        label: "Ephemeral",
        tone: "neutral",
        title: "Temporary worker — shuts down when its session ends",
      };
    }
    if (lc.mode === "foreground") {
      return {
        label: "Session",
        tone: "neutral",
        title: "Running in foreground — stops when Ctrl-C or terminal closes",
      };
    }
    // background mode
    if (lc.shutdownPolicy === "until_jobs_done") {
      return {
        label: "Until jobs done",
        tone: "neutral",
        title: "Background worker — exits automatically after queued jobs finish",
      };
    }
    if (lc.shutdownPolicy === "persistent") {
      return {
        label: "Always-on",
        tone: "neutral",
        title: "Persistent background worker",
      };
    }
    if (lc.shutdownPolicy === "idle_timeout") {
      const mins = lc.idleTimeoutSecs ? Math.round(lc.idleTimeoutSecs / 60) : null;
      return {
        label: "Background",
        tone: "neutral",
        title: mins
          ? `Background worker — stops after ${mins}m idle`
          : "Background worker with idle timeout",
      };
    }
    return { label: "Background", tone: "neutral", title: "Running in background" };
  }
  if (ephemeralFlag || info?.ephemeral) {
    return { label: "Ephemeral", tone: "neutral" };
  }
  return null;
}

/** Concise exposure / live path badge (`Local` / `LAN (direct)` / `Remote (P2P)` / `Remote (relayed)`). */
export function workerExposureBadge(
  info: WorkerInfo | undefined,
  route: TransportKind | undefined,
  pathInfo: ConnectionPathInfo | undefined,
): WorkerBadge | null {
  const scope = info?.lifecycle?.networkScope;
  const rttSuffix =
    pathInfo?.rttMs != null && Number.isFinite(pathInfo.rttMs)
      ? ` (${pathInfo.rttMs} ms)`
      : "";

  if (route === "iroh") {
    if (scope === "lan") {
      return {
        label: "LAN (direct)",
        tone: "direct",
        title: `Encrypted direct LAN QUIC connection${rttSuffix}`,
      };
    }
    if (pathInfo?.path === "direct") {
      return {
        label: "Remote (P2P)",
        tone: "direct",
        title: `Direct peer-to-peer QUIC path${rttSuffix}`,
      };
    }
    if (pathInfo?.path === "relayed") {
      const host = info?.lifecycle?.relayHost ?? pathInfo.relayUrl ?? "us.relay.sleap.ai";
      return {
        label: "Remote (relayed)",
        tone: "relayed",
        title: `Relayed via ${host}${rttSuffix} — bulk transfers over 5 MB are guarded`,
      };
    }
    return {
      label: "Remote (connecting…)",
      tone: "neutral",
      title: "Negotiating direct P2P vs relayed QUIC path",
    };
  }

  if (route === "ws") {
    return {
      label: "Local",
      tone: "direct",
      title: "Connected over local loopback or SSH tunnel",
    };
  }

  if (scope === "local") return { label: "Local", tone: "neutral" };
  if (scope === "lan") return { label: "LAN (direct)", tone: "neutral" };
  if (scope === "remote") {
    return {
      label: info?.lifecycle?.relayHost ? "Remote (relayed)" : "Remote (P2P)",
      tone: "neutral",
    };
  }
  return null;
}

/** One hour in seconds — threshold for the idle background worker nudge banner. */
export const IDLE_BACKGROUND_NUDGE_SECS = 3600;

/**
 * True when a background worker has been sitting idle for > 1h with no active
 * jobs and allows remote stop (`remoteStopAllowed === true`).
 */
export function isIdleBackgroundNudgeDue(
  info: WorkerInfo | undefined,
  hasActiveJobs: boolean,
  nowSecs: number = Date.now() / 1000,
): boolean {
  const lc = info?.lifecycle;
  if (!lc) return false;
  if (lc.mode !== "background" || !lc.remoteStopAllowed) return false;
  if (info.busy || hasActiveJobs) return false;
  if (lc.startedAt === null) return false;
  return nowSecs - lc.startedAt >= IDLE_BACKGROUND_NUDGE_SECS;
}

export function badgeClassName(tone: WorkerBadge["tone"]): string {
  switch (tone) {
    case "direct":
      return "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30";
    case "relayed":
      return "bg-amber-500/15 text-amber-300 border border-amber-500/30";
    default:
      return "bg-zinc-700/80 text-muted-foreground border border-zinc-600/40";
  }
}
