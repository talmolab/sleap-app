/**
 * Export Clips dialog — batch export manager.
 *
 * Lists the project's videos with a per-video include checkbox and per-video
 * range/fps/scale/background, a scrubbable WYSIWYG preview of the focused video,
 * and encodes each to an H.264 mp4 (skeleton overlay burned in; PyQt parity).
 * Range/fps/scale/background are per-video. The overlay style (markers, lines,
 * opacity, trails) applies to every clip and starts from the View settings;
 * so do the H.264 encoding options. Export runs SEQUENTIALLY
 * (one encoder at a time) with per-video progress, failure-isolation, and a
 * single Cancel. Desktop writes every clip into one chosen destination folder;
 * the browser downloads them per file.
 *
 * The dialog resizes from its corner grip, and the splitter between the
 * preview and the settings moves; both are remembered while the app runs.
 */

import { instancesToShow } from "@/lib/usedPredictions";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { useAppStore } from "../../stores/appStore";
import {
  saveBytesFile,
  saveBytesToDirChunked,
  pickClipDestination,
} from "../../commands/fileCommands";
import { toast } from "@/lib/notify";
import type { LabeledFrame, Video } from "@/types";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { hasAssignedTracks } from "@/lib/colorPalettes";
import { getActiveTrackOverrides } from "@/lib/trackColorOverrides";
import {
  resolveClipFrameRange,
  computeClipOutputDimensions,
  deriveClipFilename,
  evaluateClipEncodeSupport,
  buildExportRenderedInstances,
  runClipExport,
  runClipExportBatch,
  awaitClipStep,
  describeClipExportPhase,
  CLIP_EXPORT_TIMEOUTS,
  type ClipExportPhase,
  clampClipScale,
  clipBackgroundColor,
  buildInitialClipConfigs,
  clipExportReducer,
  labeledFramesInRange,
  initialClipOverlayStyle,
  clipOverlayRenderOptions,
  clipTrailStyle,
  CLIP_COLOR_PREDICTED,
  type ClipConfig,
  type ClipOverlayStyle,
} from "@/lib/videoExport";
import {
  sanitizeClipEncodeOptions,
  type ClipEncodeOptions,
  type ClipEncoderSettings,
} from "@/lib/clipEncode";
import { encodedPreviewRun } from "@/lib/clipPreviewView";
import { ClipPreview, type EncodedPreviewResult } from "./ClipPreview";
import { ClipVideoList, type ClipJobInfo } from "./ClipVideoList";
import { ClipSettings } from "./ClipSettings";
import { ClipOverlaySettings } from "./ClipOverlaySettings";
import { ClipEncodeSettings, type ClipEncoderCaps } from "./ClipEncodeSettings";
import { renderTrails } from "@/canvas/TrailRenderer";
import { toastExported } from "@/lib/exportToast";
import { clipBoxesForFrame, renderClipBoxes } from "@/lib/clipBoxes";
import { withOpenVideo } from "@/lib/resolveVideos";
import { sleapCmd } from "@/lib/sleapPlugin";
import { invoke } from "@tauri-apps/api/core";

type Phase = "form" | "checking" | "unsupported" | "encoding";

/** Dialog + settings-pane size, kept while the app runs (CSS px). */
const layout = { width: 1100, height: 860, settingsHeight: 220 };
const MIN_W = 640;
const MIN_H = 480;
const MIN_PREVIEW_H = 160;
const MIN_SETTINGS_H = 96;

/** Ensure a video's dimensions are known (probe getFrame(0) once). */
async function ensureProbed(video: Video): Promise<void> {
  const shape = video.shape;
  if ((!shape || !shape[1] || !shape[2]) && video.backend) {
    try {
      await withOpenVideo(video, async () => {
        await video.backend?.getFrame(0);
        if (video.backend?.shape) video.shape = video.backend.shape;
      });
    } catch {
      // Dimensions stay unavailable; the preview shows its fallback.
    }
  }
}

/** Basename for a video's filename (ImageVideo filenames are string[]). */
function videoLabel(video: Video): string {
  const f = Array.isArray(video.filename) ? (video.filename[0] ?? "") : video.filename;
  const parts = String(f).split(/[\\/]/);
  return parts[parts.length - 1] || "video";
}

export function ExportClipDialog() {
  const open = useAppStore((s) => s.exportClipDialogOpen);
  const setOpen = useAppStore((s) => s.setExportClipDialogOpen);
  const video = useAppStore((s) => s.video);
  const labels = useAppStore((s) => s.labels);
  const filename = useAppStore((s) => s.filename);

  // View settings the dialog doesn't override (captured at export time).
  const trackColorOverrides = useAppStore((s) =>
    getActiveTrackOverrides(s.trackColorOverrides, s.projectPath, s.filename),
  );
  const showNonVisibleNodes = useAppStore((s) => s.showNonVisibleNodes);
  const showInstances = useAppStore((s) => s.showInstances);
  // Boxes are drawn when the View shows them (View ▸ Show Boxes).
  const showBboxes = useAppStore((s) => s.showBboxes);
  const edgeStyle = useAppStore((s) => s.edgeStyle);

  const [state, dispatch] = useReducer(clipExportReducer, { configs: [], focused: null });
  const [phase, setPhase] = useState<Phase>("checking");
  const [supportMessage, setSupportMessage] = useState("");
  const [jobs, setJobs] = useState<Map<Video, ClipJobInfo>>(new Map());
  // Bumped after a focused video is probed, to re-render the preview with dims.
  const [, bumpProbe] = useReducer((n: number) => n + 1, 0);
  const abortRef = useRef<AbortController | null>(null);
  // Cancel was clicked and the run is unwinding (usually a moment).
  const [cancelling, setCancelling] = useState(false);
  // Whole-export output options (encoder settings / "Open video when done").
  // They open on the user's last choice.
  const [openWhenDone, setOpenWhenDone] = useState(() => useAppStore.getState().clipOpenWhenDone);
  const [overlay, setOverlay] = useState<ClipOverlayStyle>(() =>
    initialClipOverlayStyle(useAppStore.getState())
  );
  const [encodeOptions, setEncodeOptions] = useState<ClipEncodeOptions>(() =>
    sanitizeClipEncodeOptions(useAppStore.getState().clipEncodeOptions)
  );
  // What the encoder can do for the focused clip, and what that clip gets
  // (null: probing).
  const [focusedEncode, setFocusedEncode] = useState<{
    caps: ClipEncoderCaps;
    settings: ClipEncoderSettings;
  } | null>(null);
  const [size, setSize] = useState({ width: layout.width, height: layout.height });
  const [settingsHeight, setSettingsHeight] = useState(layout.settingsHeight);
  const rightRef = useRef<HTMLDivElement>(null);

  const focused = state.focused;
  const focusedConfig = state.configs.find((c) => c.video === focused) ?? null;
  const focusedIndex = state.configs.findIndex((c) => c.video === focused);

  // Seed configs + run the capability probe each time the dialog opens.
  useEffect(() => {
    if (!open || !labels || !video) return;
    setPhase("checking");
    setSupportMessage("");
    setJobs(new Map());
    setOverlay(initialClipOverlayStyle(useAppStore.getState()));
    setEncodeOptions(sanitizeClipEncodeOptions(useAppStore.getState().clipEncodeOptions));
    setOpenWhenDone(useAppStore.getState().clipOpenWhenDone);
    dispatch({
      type: "reset",
      state: buildInitialClipConfigs(
        labels.videos ?? [],
        video,
        useAppStore.getState().frameRange
      ),
    });

    let cancelled = false;
    (async () => {
      await ensureProbed(video);
      if (cancelled) return;
      const srcW = video.shape?.[2] ?? 0;
      const srcH = video.shape?.[1] ?? 0;
      if (!srcW || !srcH) {
        setPhase("unsupported");
        setSupportMessage(
          "Video dimensions aren't available yet. Reopen the video (or wait for it to finish loading), then try exporting again."
        );
        return;
      }
      const dims = computeClipOutputDimensions(srcW, srcH, 1);
      // Lazy-load the mediabunny-backed pipeline so its WebCodecs wrapper isn't
      // in the app-startup bundle — only when the export dialog is opened.
      const { clipEncodeProbe } = await import("@/lib/videoExportPipeline");
      const support = await evaluateClipEncodeSupport(clipEncodeProbe, dims);
      if (cancelled) return;
      if (support.supported) {
        setPhase("form");
      } else {
        setPhase("unsupported");
        setSupportMessage(support.message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, labels, video]);

  // Probe the focused video's dimensions so the preview can render it.
  useEffect(() => {
    if (!open || !focused) return;
    let cancelled = false;
    (async () => {
      await ensureProbed(focused);
      if (!cancelled) bumpProbe();
    })();
    return () => {
      cancelled = true;
    };
  }, [open, focused]);

  // Output size of the focused clip (for the encoder probe and summary).
  const focusedOutput = useMemo(() => {
    const w = focusedConfig?.video.shape?.[2] ?? 0;
    const h = focusedConfig?.video.shape?.[1] ?? 0;
    return w && h ? computeClipOutputDimensions(w, h, clampClipScale(focusedConfig!.scale)) : null;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- shape is probed in place; bumpProbe re-renders
  }, [focusedConfig?.video, focusedConfig?.scale, focusedConfig?.video.shape?.[1], focusedConfig?.video.shape?.[2]]);
  const focusedFps = focusedConfig?.fps ?? 30;

  useEffect(() => {
    if (!open || !focusedOutput) return;
    let cancelled = false;
    (async () => {
      const { resolveClipEncoder } = await import("@/lib/videoExportPipeline");
      const r = await resolveClipEncoder(encodeOptions, focusedOutput, focusedFps);
      if (!cancelled) {
        setFocusedEncode({
          caps: { qpSupported: r.qpSupported, profiles: r.profiles },
          settings: r.settings,
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, focusedOutput, focusedFps, encodeOptions]);

  const handleOpenChange = useCallback(
    (next: boolean) => {
      // Don't allow closing mid-encode via overlay click; use Cancel instead.
      if (!next && phase === "encoding") return;
      setOpen(next);
    },
    [phase, setOpen]
  );

  const handleCancel = useCallback(() => {
    if (phase === "encoding") {
      setCancelling(true);
      abortRef.current?.abort();
      return;
    }
    setOpen(false);
  }, [phase, setOpen]);

  // Encode ONE video's clip → mp4 bytes (throws on invalid range / cancel).
  // `preview` encodes just a few frames ending at one frame, for the
  // preview's "Show encoded" view; the clip is otherwise encoded identically.
  const encodeOne = useCallback(
    async (
      cfg: ClipConfig,
      cb: {
        signal: AbortSignal;
        onProgress: (done: number, total: number) => void;
        onPhase?: (phase: ClipExportPhase) => void;
      },
      preview?: { frame: number; overlay: boolean }
    ): Promise<Uint8Array | "not-in-clip"> => {
      if (!labels) throw new Error("No project loaded.");
      const fvideo = cfg.video;
      // Setup before the first frame can wait on the video (a slow share) or
      // the encoder probe: keep it cancellable and bounded too.
      const prep = <T,>(p: Promise<T>, what: string) =>
        awaitClipStep(p, {
          signal: cb.signal,
          timeoutMs: CLIP_EXPORT_TIMEOUTS.decodeMs,
          stalledMessage: `${what} took longer than ${CLIP_EXPORT_TIMEOUTS.decodeMs / 1000} s.`,
        });
      await prep(ensureProbed(fvideo), "Opening the video");
      const len = fvideo.shape?.[0] ?? 0;
      const srcW = fvideo.shape?.[2] ?? 0;
      const srcH = fvideo.shape?.[1] ?? 0;
      const rr = resolveClipFrameRange(cfg.start, cfg.end, len);
      if (!rr.ok) throw new Error(rr.error);
      if (!Number.isFinite(cfg.fps) || cfg.fps <= 0) throw new Error("Invalid frame rate.");
      const scale = clampClipScale(cfg.scale);
      const output = computeClipOutputDimensions(srcW, srcH, scale);

      // When unlabeled frames are left out: only the frames with instances,
      // back to back (PyQt's default; ours writes every frame).
      const clipFrames = cfg.includeUnlabeled
        ? undefined
        : labeledFramesInRange(labels, fvideo, rr.range);
      let frames = clipFrames;
      if (preview) {
        const run = encodedPreviewRun(
          clipFrames ?? null,
          rr.range,
          preview.frame,
          cfg.fps,
          encodeOptions.keyFrameInterval
        );
        if (run.length === 0) return "not-in-clip";
        frames = run;
      }
      const withOverlay = preview?.overlay ?? true;

      const frameToLf = new Map<number, LabeledFrame>();
      for (const lf of labels.find({ video: fvideo })) frameToLf.set(lf.frameIdx, lf);
      const tracks = labels.tracks;
      const projectHasTracks = hasAssignedTracks(labels);
      const overlayForFrame = (frameIdx: number) => {
        const lf = withOverlay ? frameToLf.get(frameIdx) : undefined;
        if (!lf) return [];
        return buildExportRenderedInstances(instancesToShow(lf), {
          palette: overlay.palette,
          distinctlyColor: overlay.colorBy,
          colorPredicted: CLIP_COLOR_PREDICTED,
          showNonVisibleNodes,
          tracks,
          video: fvideo,
          projectHasTracks,
          trackColorOverrides,
        });
      };

      const trails = clipTrailStyle(overlay);
      const drawBoxes = withOverlay && showInstances && showBboxes;
      const boxStyle = {
        palette: overlay.palette,
        colorBy: overlay.colorBy,
        colorPredicted: CLIP_COLOR_PREDICTED,
        projectHasTracks,
        trackColorOverrides,
      };
      const { buildClipExportPipeline, decodeExportFrame, resolveClipEncoder } = await prep(
        import("@/lib/videoExportPipeline"),
        "Loading the encoder"
      );
      const { settings: encode } = await prep(
        resolveClipEncoder(encodeOptions, output, cfg.fps),
        "Checking the encoder"
      );
      const deps = buildClipExportPipeline({
        output,
        fps: cfg.fps,
        video: fvideo,
        decodeFrame: (frameIdx) => decodeExportFrame(fvideo, frameIdx),
        overlayForFrame,
        // Under the poses: the motion trails, then the boxes.
        renderUnderlay:
          (trails.length > 0 && withOverlay) || drawBoxes
            ? (ctx, frameIdx, zoom) => {
                if (trails.length > 0 && withOverlay) {
                  renderTrails(
                    ctx,
                    labels,
                    frameIdx,
                    fvideo,
                    trails.length,
                    tracks,
                    overlay.palette,
                    zoom,
                    trackColorOverrides,
                    trails.style
                  );
                }
                if (drawBoxes) {
                  renderClipBoxes(
                    ctx,
                    clipBoxesForFrame(labels, frameToLf.get(frameIdx), fvideo, boxStyle),
                    overlay.poseOpacity
                  );
                }
              }
            : undefined,
        encode,
      });
      return runClipExport(
        {
          range: rr.range,
          fps: cfg.fps,
          scale,
          sourceWidth: srcW,
          sourceHeight: srcH,
          output,
          background: clipBackgroundColor(cfg.background),
          frames,
          renderOptions: {
            edgeStyle,
            showInstances,
            showNonVisibleNodes,
            showTrackScore: false,
            ...clipOverlayRenderOptions(overlay),
          },
        },
        deps,
        { signal: cb.signal, onProgress: cb.onProgress, onPhase: cb.onPhase }
      );
    },
    [
      labels,
      showNonVisibleNodes,
      showInstances,
      showBboxes,
      edgeStyle,
      overlay,
      trackColorOverrides,
      encodeOptions,
    ]
  );

  // The preview's "Show encoded" view: encode the frames leading up to the
  // shown one with the current settings, and decode that frame back.
  const renderEncoded = useCallback(
    async (
      frameIdx: number,
      opts: { signal: AbortSignal; overlay: boolean }
    ): Promise<EncodedPreviewResult> => {
      if (!focusedConfig) return null;
      const bytes = await encodeOne(
        focusedConfig,
        { signal: opts.signal, onProgress: () => {} },
        { frame: frameIdx, overlay: opts.overlay }
      );
      if (bytes === "not-in-clip") return "not-in-clip";
      const { decodeLastClipFrame } = await import("@/lib/videoExportPipeline");
      return decodeLastClipFrame(bytes);
    },
    [encodeOne, focusedConfig]
  );
  // Everything the encoded frame depends on besides the frame itself.
  const encodeKey = useMemo(
    () =>
      JSON.stringify([
        encodeOptions,
        overlay,
        focusedConfig?.scale,
        focusedConfig?.fps,
        focusedConfig?.background,
        focusedConfig?.start,
        focusedConfig?.end,
        focusedConfig?.includeUnlabeled,
        showNonVisibleNodes,
        showInstances,
        showBboxes,
        edgeStyle,
        trackColorOverrides,
      ]),
    [encodeOptions, overlay, focusedConfig, showNonVisibleNodes, showInstances, showBboxes, edgeStyle, trackColorOverrides]
  );

  const handleExportBatch = useCallback(
    async (all: boolean) => {
      if (!labels) return;
      const toExport = (
        all ? state.configs.map((c) => ({ ...c, include: true })) : state.configs
      ).filter((c) => c.include);
      if (toExport.length === 0) {
        toast.error("No videos selected", {
          description: "Select at least one video to export.",
        });
        return;
      }

      // Choose the destination once (desktop folder) or per-file (browser).
      const dest = await pickClipDestination();
      if (dest.mode === "cancelled") return;
      const app = useAppStore.getState();
      app.set("clipEncodeOptions", encodeOptions);
      app.set("clipOpenWhenDone", openWhenDone);
      const dir = dest.mode === "dir" ? dest.dir : null;

      const queued = new Map<Video, ClipJobInfo>();
      for (const c of toExport) queued.set(c.video, { status: "queued" });
      setJobs(queued);

      const controller = new AbortController();
      abortRef.current = controller;
      setCancelling(false);
      setPhase("encoding");
      const savedPaths: string[] = [];
      const failures: string[] = [];
      try {
        const summary = await runClipExportBatch(toExport, {
          exportOne: async (cfg, cbk) => {
            const bytes = await encodeOne(cfg, cbk);
            if (bytes === "not-in-clip") throw new Error("Nothing to export.");
            return bytes;
          },
          saveOne: async (cfg, bytes, signal) => {
            const len = cfg.video.shape?.[0] ?? 0;
            const rr = resolveClipFrameRange(cfg.start, cfg.end, len);
            const range = rr.ok ? rr.range : { start: cfg.start, end: cfg.end };
            const name = deriveClipFilename(filename, range, videoLabel(cfg.video));
            const saved = dir
              ? await saveBytesToDirChunked(dir, name, bytes, signal)
              : await saveBytesFile(bytes, name, { name: "MP4 Video", ext: "mp4" });
            if (saved) savedPaths.push(saved);
            return saved;
          },
          onStatus: (v, status, extra) => {
            if (status === "error" && extra?.error) failures.push(extra.error);
            setJobs((prev) => {
              const m = new Map(prev);
              m.set(v, { status, progress: extra?.progress, phase: extra?.phase, error: extra?.error });
              return m;
            });
          },
          signal: controller.signal,
        });

        const { done, failed, cancelled } = summary;
        if (failed === 0 && cancelled === 0) {
          const title = `Exported ${done} clip${done === 1 ? "" : "s"}`;
          const where = savedPaths.length === 1 ? savedPaths[0] : dir;
          if (where) toastExported(title, where, dir !== null);
          else toast.success(title);
          // PyQt's "Open video when done": play a single clip, or show the
          // folder of several (desktop only — the browser downloaded them).
          if (openWhenDone && dir && savedPaths.length > 0) {
            const [cmd, path] =
              savedPaths.length === 1
                ? ["open_in_default_app", savedPaths[0]]
                : ["reveal_in_file_manager", savedPaths[0]];
            void invoke(sleapCmd(cmd), { path }).catch((e: unknown) =>
              console.warn(`[ExportClip] ${cmd} failed:`, e)
            );
          }
        } else if (cancelled > 0) {
          toast.info(`Export cancelled — ${done} done, ${cancelled} skipped`);
        } else {
          const reasons = [...new Set(failures)];
          toast.error(`Exported ${done} of ${done + failed} — ${failed} failed`, {
            description: reasons.length ? reasons.join(" ") : undefined,
          });
        }
      } finally {
        abortRef.current = null;
        setCancelling(false);
        setPhase((p) => (p === "encoding" ? "form" : p));
      }
    },
    [labels, state.configs, filename, encodeOne, openWhenDone, encodeOptions]
  );

  if (!video || !labels) return null;

  const encoding = phase === "encoding";
  const unsupported = phase === "unsupported";
  const checking = phase === "checking";
  const nIncluded = state.configs.filter((c) => c.include).length;

  // Overall + current-video progress derived from job state.
  const jobsArr = [...jobs.values()];
  const finished = jobsArr.filter(
    (j) => j.status === "done" || j.status === "error" || j.status === "cancelled"
  ).length;
  const current = jobsArr.find((j) => j.status === "encoding");
  const curPct =
    current?.progress && current.progress.total
      ? Math.round((current.progress.done / current.progress.total) * 100)
      : 0;

  // Corner grip: the dialog is centred, so it grows by twice the drag to keep
  // the grip under the pointer.
  const startResize = (e: React.PointerEvent) => {
    e.preventDefault();
    const x0 = e.clientX;
    const y0 = e.clientY;
    // From the size on screen: the stored one may be larger than this window.
    const rect = (e.currentTarget as HTMLElement).parentElement?.getBoundingClientRect();
    const w0 = rect?.width ?? size.width;
    const h0 = rect?.height ?? size.height;
    const move = (ev: PointerEvent) => {
      const width = Math.max(MIN_W, Math.min(window.innerWidth - 16, w0 + 2 * (ev.clientX - x0)));
      const height = Math.max(MIN_H, Math.min(window.innerHeight - 16, h0 + 2 * (ev.clientY - y0)));
      layout.width = width;
      layout.height = height;
      setSize({ width, height });
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  // Splitter between the preview (above, takes the rest) and the settings.
  const startSplit = (e: React.PointerEvent) => {
    e.preventDefault();
    const y0 = e.clientY;
    const s0 = settingsHeight;
    const total = rightRef.current?.clientHeight ?? 0;
    const move = (ev: PointerEvent) => {
      const max = Math.max(MIN_SETTINGS_H, total - MIN_PREVIEW_H - 8);
      const h = Math.max(MIN_SETTINGS_H, Math.min(max, s0 - (ev.clientY - y0)));
      layout.settingsHeight = h;
      setSettingsHeight(h);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  const nudgeSplit = (delta: number) => {
    const total = rightRef.current?.clientHeight ?? 0;
    const max = Math.max(MIN_SETTINGS_H, total - MIN_PREVIEW_H - 8);
    const h = Math.max(MIN_SETTINGS_H, Math.min(max, settingsHeight + delta));
    layout.settingsHeight = h;
    setSettingsHeight(h);
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        className="flex flex-col overflow-hidden sm:max-w-none max-w-[calc(100vw-1rem)] max-h-[calc(100vh-1rem)] gap-3"
        style={{ width: size.width, height: size.height }}
      >
        <DialogHeader className="shrink-0">
          <DialogTitle>Export Clips</DialogTitle>
          <DialogDescription>
            Export labeled clips (skeleton overlay burned in) to mp4. Pick a
            range per video by scrubbing the preview or editing the fields, then
            export the selected videos.
          </DialogDescription>
        </DialogHeader>

        {unsupported ? (
          <div className="py-2 text-sm text-muted-foreground">{supportMessage}</div>
        ) : (
          <div className="flex gap-3 flex-1 min-h-0">
            {/* Left: video list */}
            <div className="w-56 shrink-0 min-h-0">
              <ClipVideoList
                configs={state.configs}
                focused={focused}
                jobs={jobs}
                disabled={encoding}
                onFocus={(v) => dispatch({ type: "focus", video: v })}
                onToggleInclude={(v) => dispatch({ type: "toggleInclude", video: v })}
                onSetAll={(include) => dispatch({ type: "setAllIncluded", include })}
              />
            </div>

            {/* Right: preview | splitter | per-video + output settings */}
            <div ref={rightRef} className="flex flex-1 min-w-0 min-h-0 flex-col">
              {encoding ? (
                <div className="space-y-1 pt-1">
                  <Progress value={curPct} />
                  <p className="text-xs text-muted-foreground">
                    Exporting video {Math.min(finished + 1, jobs.size)} of {jobs.size} ({curPct}%):{" "}
                    {cancelling
                      ? "cancelling…"
                      : describeClipExportPhase(current?.phase, current?.progress)}
                  </p>
                </div>
              ) : (
                <>
                  <div className="flex-1 min-h-0" style={{ minHeight: MIN_PREVIEW_H }}>
                    {focused && focusedConfig && (
                      <ClipPreview
                        key={focusedIndex}
                        video={focused}
                        start={focusedConfig.start}
                        end={focusedConfig.end}
                        scale={focusedConfig.scale}
                        overlay={overlay}
                        onRangeChange={(s, e) =>
                          dispatch({ type: "setRange", video: focused, start: s, end: e })
                        }
                        renderEncoded={renderEncoded}
                        encodeKey={encodeKey}
                      />
                    )}
                  </div>
                  <div
                    role="separator"
                    aria-orientation="horizontal"
                    aria-label="Resize preview and settings"
                    tabIndex={0}
                    className="group flex h-3 shrink-0 cursor-row-resize items-center justify-center outline-none"
                    onPointerDown={startSplit}
                    onKeyDown={(e) => {
                      if (e.key === "ArrowUp") nudgeSplit(24);
                      else if (e.key === "ArrowDown") nudgeSplit(-24);
                      else return;
                      e.preventDefault();
                    }}
                    title="Drag to resize the preview"
                  >
                    <div className="h-1 w-12 rounded-full bg-border group-hover:bg-muted-foreground group-focus-visible:bg-ring" />
                  </div>
                  <div
                    className="shrink-0 min-h-0 space-y-3 overflow-y-auto pr-1"
                    style={{ height: settingsHeight }}
                  >
                    {focusedConfig && (
                      <ClipSettings
                        config={focusedConfig}
                        disabled={encoding}
                        onRange={(s, e) =>
                          dispatch({ type: "setRange", video: focusedConfig.video, start: s, end: e })
                        }
                        onFps={(fps) => dispatch({ type: "setFps", video: focusedConfig.video, fps })}
                        onScale={(scale) =>
                          dispatch({ type: "setScale", video: focusedConfig.video, scale })
                        }
                        onBackground={(background) =>
                          dispatch({ type: "setBackground", video: focusedConfig.video, background })
                        }
                        onIncludeUnlabeled={(includeUnlabeled) =>
                          dispatch({
                            type: "setIncludeUnlabeled",
                            video: focusedConfig.video,
                            includeUnlabeled,
                          })
                        }
                      />
                    )}
                    <ClipOverlaySettings
                      style={overlay}
                      // Every skeleton's nodes: a trail follows the named node on
                      // instances that have it, else their center.
                      nodeNames={[...new Set(labels.skeletons.flatMap((sk) => sk.nodeNames))]}
                      hasTracks={hasAssignedTracks(labels)}
                      onChange={(patch) => setOverlay((o) => ({ ...o, ...patch }))}
                    />
                    <ClipEncodeSettings
                      options={encodeOptions}
                      onOptions={(patch) =>
                        setEncodeOptions((o) => sanitizeClipEncodeOptions({ ...o, ...patch }))
                      }
                      openWhenDone={openWhenDone}
                      onOpenWhenDone={setOpenWhenDone}
                      caps={focusedEncode?.caps ?? { qpSupported: null, profiles: null }}
                      resolved={focusedEncode?.settings ?? null}
                      output={focusedOutput}
                      fps={focusedFps}
                    />
                  </div>
                </>
              )}
            </div>
          </div>
        )}

        <DialogFooter className="items-center shrink-0">
          {!unsupported && !encoding && (
            <span className="text-xs text-muted-foreground mr-auto">
              {nIncluded} of {state.configs.length} selected
            </span>
          )}
          <Button variant="ghost" onClick={handleCancel}>
            Cancel
          </Button>
          {!unsupported && (
            <>
              <Button
                variant="secondary"
                onClick={() => handleExportBatch(true)}
                disabled={encoding || checking || state.configs.length === 0}
              >
                Export all
              </Button>
              <Button
                onClick={() => handleExportBatch(false)}
                disabled={encoding || checking || nIncluded === 0}
              >
                {encoding ? "Exporting…" : `Export selected (${nIncluded})`}
              </Button>
            </>
          )}
        </DialogFooter>
        <div
          aria-hidden
          className="absolute bottom-0 right-0 h-4 w-4 cursor-nwse-resize touch-none"
          onPointerDown={startResize}
          title="Drag to resize"
        >
          <svg viewBox="0 0 16 16" className="h-4 w-4 text-muted-foreground/70">
            <path d="M15 6 6 15M15 10l-5 5M15 14l-1 1" stroke="currentColor" strokeWidth="1.2" fill="none" />
          </svg>
        </div>
      </DialogContent>
    </Dialog>
  );
}
