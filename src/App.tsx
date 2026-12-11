import { useEffect, useRef } from "react";
import { AppShell } from "./components/layout/AppShell";
import { QuitConfirmDialog } from "./components/dialogs/QuitConfirmDialog";
import { SkeletonExitPromptDialog } from "./components/dialogs/SkeletonExitPromptDialog";
import { useKeyboardShortcuts } from "./hooks/useKeyboardShortcuts";
import { useNativeMenu } from "@/lib/menu/useNativeMenu";
import { useWindowTitle } from "./hooks/useWindowTitle";
import { useAppStore } from "./stores/appStore";
import { useEnvironmentStore } from "./stores/environmentStore";
import { useAppUpdateStore } from "./stores/appUpdateStore";
import { useSleapShareStore } from "./stores/sleapShareStore";
import {
  startManagedWorkerStatusListener,
  useManagedWorkerStore,
} from "./stores/managedWorkerStore";
import { applyHashState, initUrlStateSync } from "./lib/urlState";
import { loadProjectFromUrl } from "./lib/loadProject";
import {
  parseSleapDeepLink,
  readOpenRequest,
  stripOpenParamsFromUrl,
  type OpenUrlRequest,
} from "./lib/urlOpen";
import { getSleapShareBaseUrl } from "./lib/sleapShare/config";
import {
  loadFilePaths,
  stripSpawnedPaths,
  takeSpawnedPaths,
  wasSpawnedWithPaths,
  type LoadFileEvent,
} from "./lib/windowRouting";
import { takeDroppedFolders } from "./lib/droppedFolders";
import { isTauri } from "./platform";
import { quitApp, setupCloseHandler } from "./lib/quit";
import { requestStopServing } from "./lib/managedWorkerStop";
import { toast } from "./lib/notify";
import {
  configureLibavDecoder,
  registerLibavH264Decoder,
  nativeH264DecodableSync,
  overrideNativeH264Decodable,
  configureWebDemuxer,
} from "@talmolab/sleap-io.js";
import { sleapCmd } from "./lib/sleapPlugin";
import { checkUpdateCached } from "./lib/updateCheckCache";
import { readTutorialParam, TUTORIAL_PARAM } from "./lib/tutorial/startTutorial";

// Drain (take, once) the pending "initial file" slot in Rust. The slot is
// populated from a CLI argument on launch OR a macOS file-association open
// (RunEvent::Opened). get_initial_file take()s the slot, so draining it from
// both the launch poll and the `open-file` listener is race-safe: whoever runs
// first gets the path, the other gets null (no double-handling).
async function takeInitialFile(): Promise<string | null> {
  const { invoke } = await import("@tauri-apps/api/core");
  // Prefixed for the inlined `sleap` plugin so it resolves from the
  // http://localhost origin (bundled builds) as well as the dev origin.
  return invoke<string | null>(sleapCmd("get_initial_file"));
}

// Drain (take, once) the pending `sleap://` deep-link URL slot in Rust.
async function takeInitialUrl(): Promise<string | null> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string | null>(sleapCmd("get_initial_url"));
}

async function openUrlRequestHere(req: OpenUrlRequest): Promise<void> {
  const viewState =
    req.videoIdx !== undefined || req.frameIdx !== undefined
      ? { videoIdx: req.videoIdx, frameIdx: req.frameIdx }
      : undefined;
  await loadProjectFromUrl(req.url, {
    displayName: req.name,
    ticket: req.ticket,
    viewState,
    confirmExternalOrigin: true,
  });
}

// Load `paths` into THIS window directly (bypassing routing). Used for
// cold-start opens and for a window spawned specifically to hold a file. Routed
// by extension before any read: a `.slp` goes through the project loader, a
// bare video opens as an untitled project (see windowRouting.loadPathsHere).
async function loadPathHere(paths: string[]): Promise<void> {
  const { loadPathsHere } = await import("./lib/windowRouting");
  await loadPathsHere(paths);
}

// Guards the one-time "software decoding" toast against React StrictMode, which
// double-invokes effects in dev (the toast would otherwise appear twice).
let softwareDecodingToastShown = false;

/**
 * A tray menu action handed to this window (Rust brought it forward first).
 * Stop Serving and Stop Serving & Quit go through the one stop path that asks
 * first when a remote job is running.
 */
async function handleTrayAction(action: string | null | undefined): Promise<void> {
  if (action === "stop-serving") {
    await requestStopServing("stop");
    return;
  }
  if (action === "stop-and-quit") {
    await quitApp();
    return;
  }
  if (action !== "copy-pair-code") return;
  useAppStore.getState().setConnectWindowOpen(true, "this-computer");
  const res = await useManagedWorkerStore.getState().fetchPairCode();
  if (res?.code) {
    try {
      await navigator.clipboard?.writeText(res.code);
      toast.success("Pairing code copied to clipboard");
    } catch {
      toast.info("Pairing code ready in Connect → This Computer");
    }
  }
}

export default function App() {
  useKeyboardShortcuts();
  useNativeMenu();
  useWindowTitle();

  useEffect(() => {
    setupCloseHandler();
  }, []);

  // Desktop managed worker status listener + tray menu actions (e.g. Copy Pairing Code).
  useEffect(() => {
    if (!isTauri) return;
    const stopStatus = startManagedWorkerStatusListener();
    let active = true;
    let unlistenTray: (() => void) | undefined;
    (async () => {
      // Listen on THIS window only: Rust emit_to()s tray actions to the one
      // window it brought forward, but a global listen() (target Any) would
      // receive them in every window and prompt / quit once per window.
      const { getCurrentWebviewWindow } = await import("@tauri-apps/api/webviewWindow");
      const fn = await getCurrentWebviewWindow().listen<string>(
        "managed-worker-tray-action",
        (event) => void handleTrayAction(event.payload),
      );
      if (active) unlistenTray = fn;
      else fn();
      // The tray may have created this window for an action before its page
      // was listening: collect that action now.
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const pending = await invoke<string | null>(sleapCmd("managed_worker_take_tray_action"));
        if (pending && active) await handleTrayAction(pending);
      } catch {
        // Older backend / no IPC: nothing queued.
      }
    })();
    return () => {
      active = false;
      stopStatus();
      unlistenTray?.();
    };
  }, []);

  // Re-apply the persisted UI scale to the CSS var on boot. uiScale is restored
  // into the store by zustand-persist, but the --ui-scale var is otherwise only
  // set inside the +/- handlers, so without this a reload would not re-scale.
  // Kept in sync from then on, so every writer (View ▸ Text Size, the status
  // bar, Preferences, Reset) only has to change the store.
  useEffect(() => {
    const apply = (scale: number) => document.documentElement.style.setProperty("--ui-scale", String(scale));
    apply(useAppStore.getState().uiScale);
    return useAppStore.subscribe((s) => s.uiScale, apply);
  }, []);

  // Register the libav.js H.264 software-decoder fallback, and warn only when it
  // is actually needed. On Linux/WebKitGTK many systems can't decode H.264 with
  // hardware acceleration; the fallback decodes it in WASM so MP4 videos render
  // instead of showing blank frames. macOS, Windows, and Linux-with-codec keep
  // using native decode — the decoder self-gates on a real `isConfigSupported`
  // probe (this supersedes the old API-presence-only webcodecsProbe check).
  useEffect(() => {
    (async () => {
      configureLibavDecoder({
        wasmBaseUrl: `${import.meta.env.BASE_URL}decoders/libav-h264`,
      });
      // Dev/test: force the software path even where native H.264 works, to
      // exercise the fallback end-to-end. Enable with VITE_FORCE_LIBAV_H264=1 or
      // a `?forceLibavH264` URL parameter.
      const forced =
        import.meta.env.VITE_FORCE_LIBAV_H264 === "1" ||
        new URLSearchParams(window.location.search).has("forceLibavH264");
      if (forced) overrideNativeH264Decodable(false);

      await registerLibavH264Decoder(); // registers + resolves the native probe

      if (nativeH264DecodableSync() === false && !softwareDecodingToastShown) {
        softwareDecodingToastShown = true;
        toast.info("Using software video decoding", {
          description:
            "This system can't decode H.264 with hardware acceleration, so video is " +
            "decoded in software (WASM). Playback and scrubbing may be slower, " +
            "especially at 1080p.",
          duration: 9000,
        });
      }
    })().catch((err) => {
      console.warn("[app] libav H.264 fallback setup failed:", err);
    });
  }, []);

  // Point the AVI backend (web-demuxer) at its vendored wasm so `.avi`/`.wmv`
  // videos decode without an external ffmpeg install. web-demuxer fetches the
  // wasm INSIDE a Worker, whose base URL differs from the page, so it must be an
  // ABSOLUTE URL (a bare `/decoders/...` path 404s in the worker). Synchronous +
  // idempotent — it only stores the path; the wasm is lazily fetched on the
  // first `.avi` open. Mirrors the libav decoder-config seam above.
  useEffect(() => {
    try {
      const wasmFilePath = new URL(
        `${import.meta.env.BASE_URL}decoders/web-demuxer/web-demuxer.wasm`,
        window.location.origin
      ).href;
      configureWebDemuxer({ wasmFilePath });
    } catch (err) {
      console.warn("[app] web-demuxer (AVI) setup failed:", err);
    }
  }, []);

  const projectLoaded = useAppStore((s) => s.projectLoaded);
  const hashApplied = useRef(false);

  // Cold-start open (Tauri only): either this window was spawned to hold a
  // specific file (`?openFile=` — the "open in a new window" routing) or it's
  // the initial window receiving a CLI-arg / macOS file-association path from the
  // Rust slot. Both load directly into THIS window (no routing needed — a spawned
  // window is dedicated, and at cold start nothing else is open). Crash-recovery
  // drafts are NOT auto-restored here — the WelcomeScreen "Restore unsaved work?"
  // card surfaces them (recoverableDrafts.ts), so recovery is an escapable click.
  useEffect(() => {
    if (!isTauri) return;
    (async () => {
      // One path for a `.slp` window; one per video when several videos were
      // opened together (they become one untitled project).
      const search = window.location.search;
      if (wasSpawnedWithPaths(search)) {
        // Strip the param so a later reload of this window doesn't reopen the
        // original file (this window may hold a different project by then).
        window.history.replaceState(null, "", stripSpawnedPaths(window.location.href));
        await takeSpawnedPaths(search)
          .then(loadPathHere)
          .catch((err) => console.warn("[app] Failed to open spawned-window file:", err));
        return;
      }
      const spawnedUrl = readOpenRequest(window.location.search, window.location.hash);
      if (spawnedUrl) {
        window.history.replaceState(null, "", stripOpenParamsFromUrl(window.location.href));
        await openUrlRequestHere(spawnedUrl).catch((err) =>
          console.warn("[app] Failed to open spawned-window URL:", err)
        );
        return;
      }
      const path = await takeInitialFile();
      if (path) {
        console.log("[app] Loading initial file:", path);
        await loadPathHere([path]).catch((err) =>
          console.warn("[app] Failed to load initial file:", err)
        );
        return;
      }
      const rawDeepLink = await takeInitialUrl();
      if (rawDeepLink) {
        const req = parseSleapDeepLink(rawDeepLink, getSleapShareBaseUrl());
        if (req) {
          await openUrlRequestHere(req).catch((err) =>
            console.warn("[app] Failed to load initial deep-link URL:", err)
          );
        }
      }
    })();
  }, []);

  // A window opened by "Start Tutorial" while another project was open
  // (`?tutorial=1`, see lib/tutorial/startTutorial.ts) starts the tutorial
  // here. Stripped first so a reload doesn't restart it.
  useEffect(() => {
    if (!readTutorialParam(window.location.search)) return;
    const url = new URL(window.location.href);
    url.searchParams.delete(TUTORIAL_PARAM);
    window.history.replaceState(null, "", url.toString());
    useAppStore.getState().startTutorial();
  }, []);

  // Browser "Open in SLEAP" deep link (issue #217): sleap-share navigates the
  // browser to `…/?open=<encoded slp download url>[&name=...][#v=&f=&ticket=...]`.
  // Stream that remote .slp straight into the viewer, stripping ?open= and #ticket=
  // from the address bar immediately while keeping #v=&f= view-state.
  useEffect(() => {
    if (isTauri) return;
    const req = readOpenRequest(window.location.search, window.location.hash);
    if (!req) return;
    window.history.replaceState(null, "", stripOpenParamsFromUrl(window.location.href));
    void openUrlRequestHere(req);
  }, []);

  // macOS "Open With" / file-association while the app is ALREADY running (or
  // that lands after the launch poll). Finder delivers it as an Apple Event,
  // which Rust forwards as a broadcast `open-file`; the first window to drain the
  // slot routes the path through openOrFocusPath — focus the window that already
  // has it, load into an empty window, or spawn a new one — so a running project
  // is never clobbered.
  useEffect(() => {
    if (!isTauri) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    (async () => {
      const { listen } = await import("@tauri-apps/api/event");
      const fn = await listen("open-file", async () => {
        const path = await takeInitialFile();
        if (!path) return;
        const { openOrFocusPath } = await import("./lib/windowRouting");
        await openOrFocusPath(path).catch((err) =>
          console.warn("[app] Failed to route opened file:", err)
        );
      });
      // Component may have unmounted before the listener resolved.
      if (active) unlisten = fn;
      else fn();
    })();
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  // Targeted load: openOrFocusPath sends `load-file` (emitTo) to a specific
  // empty window when it routes an open there. Only the targeted window receives
  // it; load the payload path in place.
  useEffect(() => {
    if (!isTauri) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    (async () => {
      const { listen } = await import("@tauri-apps/api/event");
      const fn = await listen<LoadFileEvent>("load-file", async (event) => {
        await loadPathHere(loadFilePaths(event.payload)).catch((err) =>
          console.warn("[app] Failed to load routed file:", err)
        );
      });
      if (active) unlisten = fn;
      else fn();
    })();
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  // Warm-start `sleap://` deep links (macOS RunEvent::Opened, Windows/Linux
  // single-instance). Drains the Rust InitialUrl slot once and routes through
  // openOrFocusUrl so an already-loaded project is never clobbered.
  useEffect(() => {
    if (!isTauri) return;
    let active = true;
    let unlistenOpen: (() => void) | undefined;
    let unlistenLoad: (() => void) | undefined;
    (async () => {
      const { listen } = await import("@tauri-apps/api/event");
      const fnOpen = await listen("open-url", async () => {
        const raw = await takeInitialUrl();
        if (!raw) return;
        const req = parseSleapDeepLink(raw, getSleapShareBaseUrl());
        if (!req) return;
        const { openOrFocusUrl } = await import("./lib/windowRouting");
        await openOrFocusUrl(req).catch((err) =>
          console.warn("[app] Failed to route deep-link URL:", err)
        );
      });
      const fnLoad = await listen<OpenUrlRequest>("load-url", async (event) => {
        const req = event.payload;
        if (!req?.url) return;
        await openUrlRequestHere(req).catch((err) =>
          console.warn("[app] Failed to load routed URL:", err)
        );
      });
      if (active) {
        unlistenOpen = fnOpen;
        unlistenLoad = fnLoad;
      } else {
        fnOpen();
        fnLoad();
      }
    })();
    return () => {
      active = false;
      unlistenOpen?.();
      unlistenLoad?.();
    };
  }, []);

  // Keep activeShareSource / activeRemoteUrl aligned when the user opens a local
  // file, Save-As's to disk, or closes back to Welcome.
  useEffect(() => {
    return useAppStore.subscribe(
      (s) => `${s.projectLoaded}:${s.projectPath ?? ""}:${s.quickOpenMedia?.name ?? ""}`,
      () => {
        const { projectPath, projectLoaded, quickOpenMedia } = useAppStore.getState();
        // A video opened as an untitled project is local too, not a share.
        if (projectPath || !projectLoaded || quickOpenMedia) {
          const share = useSleapShareStore.getState();
          if (share.activeShareSource) share.setActiveShareSource(null);
          if (share.activeRemoteUrl) share.setActiveRemoteUrl(null);
          if (share.activeRemoteHeaders) share.setActiveRemoteHeaders(null);
        }
      },
    );
  }, []);

  // Keep the cross-window open-file registry (Rust WindowFiles) in sync with this
  // window's project (local file path OR active remote URL). Seeds `null`
  // (empty/Welcome) immediately so routing can reuse this window.
  useEffect(() => {
    if (!isTauri) return;
    let unsubApp: (() => void) | undefined;
    let unsubShare: (() => void) | undefined;
    (async () => {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      const label = getCurrentWindow().label;
      const { windowSetFile } = await import("./lib/windowRouting");
      const sync = () => {
        const { projectPath, projectLoaded, quickOpenMedia } = useAppStore.getState();
        const remoteUrl = useSleapShareStore.getState().activeRemoteUrl;
        // An untitled project opened from a video registers that video's path:
        // reopening the same video focuses this window, and routing doesn't
        // treat the window as empty and load something else over it. Save As
        // sets projectPath, which then wins.
        const key =
          projectPath ?? quickOpenMedia?.path ?? (projectLoaded ? remoteUrl : null);
        windowSetFile(label, key ?? null).catch(() => {});
      };
      sync();
      unsubApp = useAppStore.subscribe(
        (s) =>
          `${s.projectLoaded}:${s.projectPath ?? ""}:${s.quickOpenMedia?.path ?? ""}`,
        sync
      );
      unsubShare = useSleapShareStore.subscribe((state, prev) => {
        if (state.activeRemoteUrl !== prev.activeRemoteUrl) sync();
      });
    })();
    return () => {
      unsubApp?.();
      unsubShare?.();
    };
  }, []);

  useEffect(() => {
    // Browser whole-window drag-and-drop. Prevent the browser from navigating to
    // a dropped file, drive the drop-catcher overlay, and route a dropped video
    // into the open project (Add prompt, via windowDrop). A dropped .slp can't be
    // routed to a new tab from here (#325) → point the user at File > New Project.
    // Element dropzones (Videos panel / Welcome) claim their own drops via
    // preventDefault → `defaultPrevented` here. Desktop uses onDragDropEvent below.
    if (isTauri) return;
    const setDrag = (active: boolean) =>
      useAppStore.getState().setWindowDragActive(active);
    const hasFiles = (e: DragEvent) =>
      Array.from(e.dataTransfer?.types ?? []).includes("Files");

    const onOver = (e: DragEvent) => {
      e.preventDefault(); // required to allow the drop
      // A drop box under the pointer takes the drag (its own highlight).
      const overBox = (e.target as Element | null)?.closest?.("[data-file-dropzone]");
      setDrag(useAppStore.getState().projectLoaded && hasFiles(e) && !overBox);
    };
    const onLeave = (e: DragEvent) => {
      if (!e.relatedTarget) setDrag(false); // pointer left the window
    };
    const onDrop = (e: DragEvent) => {
      const claimed = e.defaultPrevented; // a dropzone handled it
      e.preventDefault();
      e.stopPropagation();
      setDrag(false);
      if (claimed) return;
      // A dropped folder stands for the images inside it; its entries must be
      // taken now, before the DataTransfer is emptied after this handler.
      const folders = takeDroppedFolders(e.dataTransfer);
      const files = Array.from(e.dataTransfer?.files ?? []);
      if (files.length === 0) return;
      if (files.some((f) => f.name.toLowerCase().endsWith(".slp"))) {
        if (useAppStore.getState().projectLoaded) {
          toast("A project is already open in this tab. Use File > New Project to open another in a new tab.");
        }
        return;
      }
      void (folders ?? Promise.resolve(files))
        .catch(() => files)
        .then(async (list) => {
          const m = await import("./lib/windowDrop");
          await m.routeDroppedFiles(list);
        });
    };

    window.addEventListener("dragover", onOver);
    window.addEventListener("dragleave", onLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("dragleave", onLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, []);

  // Desktop drag-and-drop (#132, #325). The Tauri webview intercepts OS file
  // drops, so the HTML drop event never fires in the desktop app — wire Tauri's
  // own drag-drop event: track drag-active for the catcher overlay, and on drop
  // route by type (video → Add; .slp → open/merge; else reject) via windowDrop.
  // A drop landing on an element-scoped dropzone ([data-file-dropzone], e.g. the
  // Videos panel) is left to that dropzone. On an empty window nothing clobbers a
  // loaded project — see routeSlpDrop. Browser drops are handled above.
  useEffect(() => {
    if (!isTauri) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    (async () => {
      const { getCurrentWebview } = await import("@tauri-apps/api/webview");
      const setDrag = (a: boolean) =>
        useAppStore.getState().setWindowDragActive(a);
      const { windowAcceptsPaths, dropBoxAt } = await import("./lib/dropTargets");
      // Cascade: a drop box under the pointer takes the drag (its own
      // highlight); elsewhere the catcher shows only for a drag the window can
      // use (.slp, media, an image folder), judged from the names as it enters.
      let accepted = false;
      const fn = await getCurrentWebview().onDragDropEvent(async (event) => {
        const p = event.payload;
        if (p.type === "enter") accepted = windowAcceptsPaths(p.paths);
        if (p.type === "enter" || p.type === "over") {
          const dpr = window.devicePixelRatio || 1;
          setDrag(accepted && !dropBoxAt(p.position.x / dpr, p.position.y / dpr));
          return;
        }
        if (p.type === "leave") {
          setDrag(false);
          return;
        }
        // type === "drop"
        setDrag(false);
        // Skip drops claimed by an element-scoped dropzone (it handles them). The
        // Tauri position is physical px → divide by DPR for elementFromPoint.
        const dpr = window.devicePixelRatio || 1;
        const el = document.elementFromPoint(p.position.x / dpr, p.position.y / dpr);
        if (el?.closest("[data-file-dropzone]")) return;
        const { routeDroppedPaths } = await import("./lib/windowDrop");
        await routeDroppedPaths(p.paths);
      });
      // Component may have unmounted before the listener resolved.
      if (active) unlisten = fn;
      else fn();
    })();
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  // Always check "stable" AND "latest" regardless of which channel the user
  // has selected in the Environment panel — this drives the blinking
  // Environment badge (AppShell's sidebar icon + WelcomeScreen's corner
  // button), so someone on "dev", or just behind on either of the other two,
  // still gets a persistent nudge. Never installs: the selected channel's
  // check below may announce or download a newer version (the "When an update
  // is out" preference, see appUpdateStore.ts), but it only goes in when
  // SLEAP quits or the user clicks Restart now.
  //
  // Skipped in tauri:dev: a local checkout's version is essentially
  // arbitrary relative to the last published release, so EVERY developer
  // running tauri:dev would permanently see "update available" with nothing
  // actionable to do about it (the Update button is already disabled for
  // local builds) — pure noise, not a real signal.
  useEffect(() => {
    if (!isTauri || import.meta.env.DEV) return;
    // checkUpdateCached itself writes the result into appStore's
    // stableUpdateAvailable/latestUpdateAvailable fields (see
    // src/lib/updateCheckCache.ts) -- this effect just needs to trigger the
    // checks, not plumb the result anywhere itself. That's also what lets
    // EnvironmentPanel.tsx's own later checks of "stable"/"latest" (e.g.
    // after this result's 1h cache TTL expires) keep the ambient badge
    // current for the rest of the session, not just at this one startup call.
    const checkChannel = async (channel: "stable" | "latest") => {
      try {
        await checkUpdateCached(channel);
      } catch (e) {
        console.warn(`[updater] ${channel}-channel check failed:`, e);
      }
    };
    void Promise.all([checkChannel("stable"), checkChannel("latest")]);
    void useAppUpdateStore.getState().checkAndNotify();
  }, []);

  // Also check sleap-nn (a `uv tool`, unrelated to the sleap-app channels
  // above) once at startup, so the Environment badge can reflect a new
  // sleap-nn release even before any project is loaded. Reuses the exact
  // same lightweight, per-version-deduped check loadProject.ts already runs
  // on project open (see environmentStore.ts's checkSleapNnUpdateAndNotify)
  // — running it here too just means the badge (and its one-time toast)
  // can fire from the Welcome screen instead of waiting for a project.
  // Unlike the sleap-app self-update effect above, this has no install-time
  // corruption risk (`uv tool upgrade` is unrelated to the running desktop
  // binary), so it isn't gated on tauri:dev.
  useEffect(() => {
    if (!isTauri) return;
    void useEnvironmentStore.getState().checkSleapNnUpdateAndNotify();
  }, []);

  // Sweep job copies left by a crash or by a window closed during a job, once
  // per window start. Same age rule as the sweep when a job writes a copy
  // (jobLabelsFile.ts), so a copy another window may still use is never
  // touched. Without this, a leftover copy would wait for the next job on a
  // format 3.0 project, which may never come.
  useEffect(() => {
    if (!isTauri) return;
    void import("@/lib/jobLabelsFile")
      .then((m) => m.sweepStaleJobCopies())
      .catch(() => {});
  }, []);

  // Apply hash state once after project loads, then start syncing
  useEffect(() => {
    if (!projectLoaded) return;
    if (!hashApplied.current) {
      applyHashState();
      hashApplied.current = true;
    }
    return initUrlStateSync();
  }, [projectLoaded]);

  return (
    <>
      <AppShell />
      <QuitConfirmDialog />
      <SkeletonExitPromptDialog />
    </>
  );
}
