/**
 * The desktop app's own update once it's being downloaded or is ready: shared
 * by the Environment panel's SLEAP App section and the startup notice, so both
 * say the same thing.
 *
 * Downloading never installs. The Rust side (src-tauri/src/update_channels.rs)
 * keeps the downloaded update and installs it when SLEAP quits, or right away
 * when the user clicks Restart now. Nothing here closes SLEAP on its own: an
 * update that did (the old Update button) took the app away from someone in
 * the middle of labeling.
 */

import { create } from "zustand";
import { isTauri } from "@/platform/index";
import { sleapCmd } from "@/lib/sleapPlugin";
import { checkUpdateCached } from "@/lib/updateCheckCache";
import { hasUnsavedWork } from "@/lib/unsavedGuard";
import { toast } from "@/lib/notify";
import { confirmDialog } from "@/stores/confirmStore";
import { usePreferencesStore } from "@/stores/preferencesStore";
import {
  useAppStore,
  type AppInstallMode,
  type UpdateChannel,
} from "@/stores/appStore";

/** A version to download, as the user (or the startup check) was shown it. */
export interface AppUpdateRequest {
  channel: UpdateChannel;
  /** The Dev channel's branch; ignored on the other channels. */
  branch: string;
  /** download_update refuses to fetch any other version. */
  version: string;
  /** Must match the check that produced `version` (see check_update). */
  allowDowngrade: boolean;
}

/** Shape the `download_update` command streams back. */
interface DownloadProgress {
  downloaded: number;
  total: number | null;
}

export type AppUpdateStartupAction = "none" | "toast" | "download";

/**
 * What the startup check does with its result. `available` is the version a
 * strict (never-older) check of the selected channel found, `ready` the one
 * already downloaded, `lastNotified` the last one announced.
 *
 * "Off — just tell me" announces each version once. "Install when I quit" downloads
 * every session — the download only lives until SLEAP exits — and says so
 * after each download (see checkAndNotify).
 */
export function appUpdateStartupAction({
  mode,
  available,
  ready,
  lastNotified,
}: {
  mode: AppInstallMode;
  available: string | null;
  ready: string | null;
  lastNotified: string | null;
}): AppUpdateStartupAction {
  if (!available || available === ready) return "none";
  if (mode === "onQuit") return "download";
  return available === lastNotified ? "none" : "toast";
}

interface AppUpdateState {
  /** The version being downloaded, or null. */
  downloading: string | null;
  /** Percent downloaded, or null while the size isn't known yet. */
  progress: number | null;
  /** The version downloaded and waiting to install when SLEAP quits. */
  ready: string | null;
  /** Picks up an update that's already downloaded (e.g. by another window). */
  init: () => Promise<void>;
  /** Downloads `req.version` without installing it. Rejects with the reason it failed. */
  download: (req: AppUpdateRequest) => Promise<void>;
  /**
   * Installs the downloaded update and restarts SLEAP, after the same checks
   * as quitting (unsaved changes, a running remote job). False if the user
   * backed out; throws if the install failed.
   */
  restartNow: () => Promise<boolean>;
  /** At startup: says a newer version is out, or downloads it, per `appInstallMode`. */
  checkAndNotify: () => Promise<void>;
}

// De-dupes a second click (or the startup download racing a click) on the same version.
let inFlight: { version: string; promise: Promise<void> } | null = null;
// Which download is the latest, so an older one finishing doesn't clear its state.
let downloadSeq = 0;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function markNotified(version: string) {
  useAppStore.getState().set("lastNotifiedAppUpdateVersion", version);
}

/** "Will be installed when you quit", with the way to do it now. */
function toastReady(version: string) {
  toast.info(`SLEAP v${version} will be installed when you quit.`, {
    action: {
      label: "Restart now",
      onClick: () => {
        useAppUpdateStore
          .getState()
          .restartNow()
          .catch((err) => toast.error("Update failed", { description: errorText(err) }));
      },
    },
  });
}

export const useAppUpdateStore = create<AppUpdateState>((set, get) => ({
  downloading: null,
  progress: null,
  ready: null,

  init: async () => {
    if (!isTauri) return;
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const ready = await invoke<string | null>(sleapCmd("downloaded_update"));
      set({ ready: ready ?? null });
    } catch (err) {
      console.warn("[updater] couldn't read the downloaded update:", err);
    }
  },

  download: (req) => {
    if (inFlight?.version === req.version) return inFlight.promise;
    const seq = ++downloadSeq;
    const promise = (async () => {
      set({ downloading: req.version, progress: null });
      try {
        const { invoke, Channel } = await import("@tauri-apps/api/core");
        const onProgress = new Channel<DownloadProgress>();
        onProgress.onmessage = ({ downloaded, total }) => {
          if (total && seq === downloadSeq) set({ progress: Math.min(100, Math.floor((downloaded / total) * 100)) });
        };
        const version = await invoke<string>(sleapCmd("download_update"), {
          channel: req.channel,
          branch: req.channel === "dev" ? req.branch : null,
          expectedVersion: req.version,
          allowDowngrade: req.allowDowngrade,
          onProgress,
        });
        set({ ready: version });
      } finally {
        if (seq === downloadSeq) {
          inFlight = null;
          set({ downloading: null, progress: null });
        }
      }
    })();
    inFlight = { version: req.version, promise };
    return promise;
  },

  restartNow: async () => {
    // Installing restarts the app — a full restart, not a hot-reload — so
    // warn first if there's anything that hasn't been saved to disk yet.
    if (hasUnsavedWork(useAppStore.getState())) {
      const proceed = await confirmDialog({
        title: "Unsaved changes",
        message: "You have unsaved changes. Installing this update will restart SLEAP. Continue?",
        confirmLabel: "Install and restart",
        destructive: true,
      });
      if (!proceed) return false;
    }
    // The restart also stops "Share This Computer": ask first if it is running
    // a remote job, and stop it cleanly before the installer swaps the files
    // (the same prompt every user-initiated stop goes through).
    const { stopServingBeforeAppRestart } = await import("@/lib/managedWorkerStop");
    if (!(await stopServingBeforeAppRestart())) return false;
    // Preferences locks its Update channel row too.
    usePreferencesStore.setState({ appUpdateInstalling: true });
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      // On Windows the installer takes over and reopens SLEAP: this never
      // returns. macOS/Linux swap the app in place, then we relaunch.
      await invoke(sleapCmd("install_downloaded_update"));
      const { relaunch } = await import("@tauri-apps/plugin-process");
      await relaunch();
      return true;
    } catch (err) {
      usePreferencesStore.setState({ appUpdateInstalling: false });
      void get().init();
      throw err;
    }
  },

  checkAndNotify: async () => {
    if (!isTauri) return;
    await get().init();
    const { updateChannel: channel, updateBranch: branch } = useAppStore.getState();
    let available: string | null;
    try {
      // Strict: a channel switch that would go to an OLDER version is the
      // Environment panel's job, never announced or downloaded on its own.
      available = (await checkUpdateCached(channel, { branch }))?.version ?? null;
    } catch (err) {
      console.warn("[updater] startup check failed:", err);
      return;
    }
    const { appInstallMode, lastNotifiedAppUpdateVersion } = useAppStore.getState();
    const action = appUpdateStartupAction({
      mode: appInstallMode,
      available,
      ready: get().ready,
      lastNotified: lastNotifiedAppUpdateVersion,
    });
    if (action === "none" || !available) return;
    const req: AppUpdateRequest = { channel, branch, version: available, allowDowngrade: false };

    if (action === "toast") {
      markNotified(available);
      toast.info(`SLEAP v${available} is available`, {
        description: "Download it now, and it installs when you quit SLEAP.",
        action: {
          label: "Download",
          onClick: () => {
            get()
              .download(req)
              .then(() => toastReady(available))
              .catch((err) => {
                toast.error("Update failed", { description: errorText(err) });
                // E.g. a newer version landed since: the cached check is stale now.
                void checkUpdateCached(channel, { force: true, branch }).catch(() => {});
              });
          },
        },
      });
      return;
    }

    try {
      await get().download(req);
    } catch (err) {
      // Nobody asked for this one, so no error toast: the badge and the
      // Environment panel still offer the update.
      console.warn("[updater] background download failed:", err);
      return;
    }
    markNotified(available);
    toastReady(available);
  },
}));
