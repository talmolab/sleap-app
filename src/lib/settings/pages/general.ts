/** General, Navigation & playback, and Labeling. */

import { useAppStore } from "@/stores/appStore";
import { GRAPH_SPECS, getGraphSpec, reconcileReduction, type StatisticGraphType } from "@/lib/statisticSeries";
import { isValidStepSize, mainShortcut, MAX_STEP_SIZE } from "@/lib/shortcuts";
import { formatShortcut } from "@/lib/formatShortcut";
import { PLAYBACK_SPEEDS } from "@/lib/persistedUiState";
import { VIDEO_BUFFER_LIMITS, cacheBudgetBytes, frameCacheMegabytes, maxUsefulLookahead } from "@/lib/videoBuffers";
import { appSetting } from "../adapters";
import { confirmAndShowDismissedAgain } from "../dismissed";
import type { SettingDef } from "../types";

const onOff = (v: unknown) => (v ? "On" : "Off");

// Same range and 5% steps as View ▸ Text Size and the status bar buttons.
const UI_SCALES = Array.from({ length: 16 }, (_, i) => Math.round((0.75 + i * 0.05) * 100) / 100);

export const GENERAL_SETTINGS: SettingDef[] = [
  {
    id: "general.uiScale",
    page: "general",
    section: "Window",
    label: "Text size",
    description: "Scales all text and controls in the window.",
    docs: "guides/view#layout",
    alsoIn: "View ▸ Text Size · status bar",
    aliases: ["zoom", "font size", "ui scale"],
    control: {
      kind: "select",
      options: () => {
        const cur = useAppStore.getState().uiScale;
        const values = UI_SCALES.includes(cur) ? UI_SCALES : [...UI_SCALES, cur].sort((a, b) => a - b);
        return values.map((v) => ({ value: String(v), label: `${Math.round(v * 100)}%` }));
      },
    },
    format: (v) => `${Math.round(Number(v) * 100)}%`,
    ...(() => {
      const b = appSetting("uiScale");
      // The select works in strings; the store keeps a number.
      return {
        ...b,
        default: String(b.default),
        get: () => String(b.get()),
        set: (v: string) => b.set(Number(v)),
      };
    })(),
  } as SettingDef,
  {
    id: "general.sidebarSide",
    page: "general",
    section: "Window",
    label: "Panels on the",
    description: "Which edge of the window the side panels sit on.",
    docs: "guides/view#layout",
    aliases: ["sidebar", "dock", "sidebar on left"],
    control: { kind: "select", options: [{ value: "right", label: "Right" }, { value: "left", label: "Left" }] },
    format: (v) => (v === "left" ? "Left" : "Right"),
    ...appSetting("sidebarSide"),
  },
  {
    id: "general.sidebarMultiPanel",
    page: "general",
    section: "Window",
    label: "Allow several panels open at once",
    description: "When off, opening a panel closes the one that was open.",
    docs: "guides/view#layout",
    aliases: ["allow multiple panels"],
    control: { kind: "toggle" },
    format: onOff,
    ...appSetting("sidebarMultiPanel", { write: (v) => useAppStore.getState().setSidebarMultiPanel(v) }),
  },
  {
    id: "general.showLabelingHints",
    page: "general",
    section: "Help",
    label: "Show hints during labeling",
    description: "Short tips the first time you use a labeling action.",
    docs: "guides/labeling#hints",
    aliases: ["tips", "show hints during labeling"],
    control: { kind: "toggle" },
    format: onOff,
    ...appSetting("showLabelingHints"),
  },
  {
    id: "general.showDismissedAgain",
    page: "general",
    section: "Help",
    label: "Show dismissed tips and prompts again",
    description: "Brings back reminders you closed and questions you answered with Always do this.",
    docs: "guides/saving#where-preferences-live",
    aliases: ["always do this", "remembered answers", "don't ask again", "reset prompts", "tips"],
    control: { kind: "action", buttonLabel: "Show again…", run: () => void confirmAndShowDismissedAgain() },
  },
];

const stepValidate = (v: unknown) =>
  isValidStepSize(v) ? null : `Enter a whole number of frames from 1 to ${MAX_STEP_SIZE.toLocaleString()}.`;

/** The keys that jump by a step size, as this user has them, named as on this computer. */
const stepKeys = (size: "medium" | "large") => () => {
  const overrides = useAppStore.getState().shortcutOverrides;
  const keys = [`frame prev ${size} step`, `frame next ${size} step`]
    .map((action) => mainShortcut(action, overrides))
    .filter((key): key is string => !!key)
    .map((key) => formatShortcut(key));
  return keys.length > 0 ? `Frames jumped by ${keys.join(" and ")}.` : "Frames per jump. No shortcut keys are set for it.";
};

const PLAYBACK_FPS_OPTIONS = [
  { value: "video", label: "Video's own frame rate" },
  { value: "30", label: "30 fps" },
];

// Same choices and wording as Labels ▸ Instance Placement Method.
const PLACEMENT_OPTIONS = [
  { value: "best", label: "Best" },
  { value: "template", label: "Template" },
  { value: "force_directed", label: "Force Directed" },
  { value: "random", label: "Random" },
  { value: "prior_frame", label: "Copy Prior Frame" },
  { value: "prediction", label: "Copy Predictions" },
];

const NEW_NODE_OPTIONS = [
  { value: "auto", label: "Match the project's format" },
  { value: "unlabeled", label: "Unlabeled (SLP 3.0)" },
  { value: "absent", label: "Absent (SLP 2.x)" },
];

const NAV_DOMAINS = [
  { value: "all", label: "All frames" },
  { value: "labeled", label: "Labeled frames only" },
  { value: "suggested", label: "Suggested frames only" },
  { value: "imaged", label: "Frames with images only" },
];

const MEMORY_SECTION = "Memory & read-ahead";
const MEMORY_DOCS = "guides/videos#memory-and-read-ahead";

/** Error text for a value that isn't a whole number in `[min, max]`, or null. */
const wholeNumberIn =
  ({ min, max }: { min: number; max: number }) =>
  (v: unknown) =>
    Number.isInteger(v) && (v as number) >= min && (v as number) <= max ? null : `Use a whole number from ${min} to ${max}.`;

const megabytes = (mb: number) => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`);

/** What the frame cache costs for the video on screen: every cached frame is 4 bytes a pixel. */
function frameCacheNote(): string | null {
  const st = useAppStore.getState();
  const shape = st.video?.shape;
  const height = shape?.[1] ?? 0;
  const width = shape?.[2] ?? 0;
  if (!(width > 0 && height > 0)) return null;
  const mb = frameCacheMegabytes(st.videoFrameCacheSize, width, height);
  return `Up to about ${megabytes(mb)} for a ${width}×${height} video like the open one.`;
}

/** How many videos like the one on screen the total holds with their caches full. */
function cacheBudgetNote(): string | null {
  const st = useAppStore.getState();
  const shape = st.video?.shape;
  const height = shape?.[1] ?? 0;
  const width = shape?.[2] ?? 0;
  if (!(width > 0 && height > 0)) return null;
  const perVideo = frameCacheMegabytes(st.videoFrameCacheSize, width, height);
  const fits = Math.floor(cacheBudgetBytes(st.videoCacheBudgetMb) / (1024 * 1024) / perVideo);
  if (fits < 1) return `Less than one video like the open one (${width}×${height}). The video you are viewing is never trimmed.`;
  return `Enough for about ${fits} ${fits === 1 ? "video" : "videos"} like the open one (${width}×${height}).`;
}

/** Say so when the frame cache is too small to hold the look-ahead asked for. */
function lookaheadNote(): string | null {
  const st = useAppStore.getState();
  const limit = maxUsefulLookahead(st.videoFrameCacheSize);
  return st.videoDecodeLookahead > limit ? `Limited to ${limit} by Frames kept in memory.` : null;
}

export const NAVIGATION_SETTINGS: SettingDef[] = [
  {
    id: "navigation.mediumStepSize",
    page: "navigation",
    section: "Arrow keys",
    label: "Medium step",
    description: "Frames jumped by Ctrl+Left and Ctrl+Right (⌘ on macOS).",
    liveDescription: stepKeys("medium"),
    docs: "guides/navigation#moving-between-frames",
    aliases: ["frame step sizes", "medium step size", "jump"],
    control: { kind: "number", min: 1, max: MAX_STEP_SIZE, unit: "frames" },
    validate: stepValidate,
    format: (v) => `${v} frames`,
    ...appSetting("mediumStepSize"),
  },
  {
    id: "navigation.largeStepSize",
    page: "navigation",
    section: "Arrow keys",
    label: "Large step",
    description: "Frames jumped by Ctrl+Shift+Left and Ctrl+Shift+Right.",
    liveDescription: stepKeys("large"),
    docs: "guides/navigation#moving-between-frames",
    aliases: ["frame step sizes", "large step size", "jump"],
    control: { kind: "number", min: 1, max: MAX_STEP_SIZE, unit: "frames" },
    validate: stepValidate,
    format: (v) => `${v} frames`,
    ...appSetting("largeStepSize"),
  },
  {
    id: "navigation.domain",
    page: "navigation",
    section: "Arrow keys",
    label: "Frames to step through",
    description: "Which frames the arrow keys visit.",
    docs: "guides/navigation#navigation-scope",
    alsoIn: "Go ▸ Navigate … · the seekbar's scope button",
    aliases: ["navigation scope", "labeled only"],
    control: { kind: "select", options: NAV_DOMAINS },
    format: (v) => NAV_DOMAINS.find((d) => d.value === v)?.label ?? String(v),
    ...appSetting("navigationDomain", { write: (v) => useAppStore.getState().setNavigationDomain(v) }),
  },
  {
    id: "navigation.snapToEmbeddedFrames",
    page: "navigation",
    section: "Arrow keys",
    label: "Skip frames without images",
    description: "In a .pkg.slp whose video isn't loaded, move only between saved frames.",
    docs: "guides/navigation#frames-without-images",
    aliases: ["embedded frames", "pkg.slp", "package", "snap", "blank frames", "imaged frames"],
    control: { kind: "toggle" },
    format: onOff,
    ...appSetting("snapToEmbeddedFrames"),
  },
  {
    id: "navigation.showSeekbarHeader",
    page: "navigation",
    section: "Seekbar",
    label: "Show seekbar graph",
    description: "The statistic row above the seekbar. Hidden anyway while the video has no labels.",
    docs: "guides/navigation#statistic-graphs",
    alsoIn: "Tracks ▸ Seekbar Header ▸ Show Seekbar Graph · the graph picker's Hide Graph",
    aliases: ["seekbar header", "instance count", "overlay", "hide graph"],
    control: { kind: "toggle" },
    format: onOff,
    ...appSetting("showSeekbarHeader"),
  },
  {
    id: "navigation.seekbarHeaderGraph",
    page: "navigation",
    section: "Seekbar",
    label: "Seekbar graph",
    description: "The statistic drawn above the seekbar.",
    docs: "guides/navigation#statistic-graphs",
    alsoIn: "Tracks ▸ Seekbar Header · the seekbar's graph picker",
    aliases: ["seekbar header", "statistic"],
    control: { kind: "select", options: GRAPH_SPECS.map((g) => ({ value: g.type, label: g.label })) },
    format: (v) => getGraphSpec(v as StatisticGraphType)?.label ?? String(v),
    ...appSetting("seekbarHeaderGraph", {
      write: (v) => {
        const s = useAppStore.getState();
        s.set("seekbarHeaderGraph", v);
        const r = reconcileReduction(v, s.seekbarHeaderReduction);
        if (r !== s.seekbarHeaderReduction) s.set("seekbarHeaderReduction", r);
      },
    }),
  },
  {
    id: "navigation.seekbarHeaderReduction",
    page: "navigation",
    section: "Seekbar",
    label: "Combine values per frame by",
    description: "How each instance's value becomes one value per frame.",
    docs: "guides/navigation#statistic-graphs",
    alsoIn: "The seekbar's graph picker",
    aliases: ["reduction", "sum", "mean", "min", "max"],
    control: {
      kind: "select",
      options: () =>
        (getGraphSpec(useAppStore.getState().seekbarHeaderGraph)?.reductions ?? []).map((r) => ({
          value: r,
          label: r.charAt(0).toUpperCase() + r.slice(1),
        })),
    },
    hidden: () => (getGraphSpec(useAppStore.getState().seekbarHeaderGraph)?.reductions.length ?? 0) === 0,
    ...appSetting("seekbarHeaderReduction"),
  },
  {
    id: "navigation.playbackSpeed",
    page: "navigation",
    section: "Playback",
    label: "Playback speed",
    description: "How fast Play runs, relative to the frame rate below.",
    docs: "guides/navigation#the-seekbar",
    alsoIn: "The seekbar's speed button",
    aliases: ["play speed", "slow motion"],
    control: { kind: "select", options: PLAYBACK_SPEEDS.map((v) => ({ value: String(v), label: `${v}×` })) },
    format: (v) => `${v}×`,
    ...(() => {
      const b = appSetting("playbackSpeed");
      // The select works in strings; the store keeps a number.
      return {
        ...b,
        default: String(b.default),
        get: () => String(b.get()),
        set: (v: string) => b.set(Number(v)),
      };
    })(),
  } as SettingDef,
  {
    id: "navigation.playbackFps",
    page: "navigation",
    section: "Playback",
    label: "Frame rate",
    description: "Play at the video's own frame rate (up to 60 fps), or always at 30 fps.",
    docs: "guides/navigation#the-seekbar",
    aliases: ["fps", "frames per second"],
    control: { kind: "select", options: PLAYBACK_FPS_OPTIONS },
    format: (v) => PLAYBACK_FPS_OPTIONS.find((o) => o.value === v)?.label ?? String(v),
    ...appSetting("playbackFps"),
  },
  {
    id: "navigation.frameCacheSize",
    page: "navigation",
    section: MEMORY_SECTION,
    label: "Frames kept in memory",
    description: "Decoded frames each open video keeps for instant stepping. Fewer uses less memory.",
    docs: MEMORY_DOCS,
    aliases: ["cache", "buffer", "ram", "memory use", "out of memory", "frame cache", "cache size"],
    control: { kind: "number", ...VIDEO_BUFFER_LIMITS.frameCacheSize, unit: "frames" },
    validate: wholeNumberIn(VIDEO_BUFFER_LIMITS.frameCacheSize),
    format: (v) => `${v} frames`,
    note: frameCacheNote,
    ...appSetting("videoFrameCacheSize"),
  },
  {
    id: "navigation.cacheBudgetMb",
    page: "navigation",
    section: MEMORY_SECTION,
    label: "Memory for all videos",
    description: "Decoded frames kept across all open videos. Past it, the least recently viewed video's frames go first.",
    docs: MEMORY_DOCS,
    aliases: ["cache", "buffer", "ram", "memory use", "out of memory", "budget", "total memory", "multiple videos"],
    control: { kind: "number", ...VIDEO_BUFFER_LIMITS.cacheBudgetMb, unit: "MB" },
    validate: wholeNumberIn(VIDEO_BUFFER_LIMITS.cacheBudgetMb),
    format: (v) => megabytes(Number(v)),
    note: cacheBudgetNote,
    ...appSetting("videoCacheBudgetMb"),
  },
  {
    id: "navigation.decodeLookahead",
    page: "navigation",
    section: MEMORY_SECTION,
    label: "Frames decoded ahead",
    description: "Frames an MP4 decodes past the one you jump to, ready for stepping forward.",
    docs: MEMORY_DOCS,
    aliases: ["lookahead", "look-ahead", "prefetch", "buffer", "preload"],
    control: { kind: "number", ...VIDEO_BUFFER_LIMITS.decodeLookahead, unit: "frames" },
    validate: wholeNumberIn(VIDEO_BUFFER_LIMITS.decodeLookahead),
    format: (v) => `${v} frames`,
    note: lookaheadNote,
    ...appSetting("videoDecodeLookahead"),
  },
  {
    id: "navigation.decodeAheadOnPlay",
    page: "navigation",
    section: MEMORY_SECTION,
    label: "Decode ahead while playing",
    description: "Keeps decoding ahead of the playhead so playback doesn't pause to catch up.",
    docs: MEMORY_DOCS,
    aliases: ["prefetch", "buffering", "playback stutter", "preload"],
    control: { kind: "toggle" },
    format: onOff,
    ...appSetting("decodeAheadOnPlay"),
  },
  {
    id: "navigation.imageReadAhead",
    page: "navigation",
    section: MEMORY_SECTION,
    label: "Read ahead in image sequences",
    description: "Reads the next few images before you reach them while stepping or playing.",
    docs: MEMORY_DOCS,
    aliases: ["prefetch", "preload", "image sequence", "network drive"],
    control: { kind: "toggle" },
    format: onOff,
    ...appSetting("imageReadAhead"),
  },
  {
    id: "navigation.tiffCacheMb",
    page: "navigation",
    section: MEMORY_SECTION,
    label: "TIFF stack memory",
    description: "Memory each open TIFF stack may use for decoded pages.",
    docs: MEMORY_DOCS,
    aliases: ["tiff", "cache", "buffer", "ram"],
    control: { kind: "number", ...VIDEO_BUFFER_LIMITS.tiffCacheMb, unit: "MB" },
    validate: wholeNumberIn(VIDEO_BUFFER_LIMITS.tiffCacheMb),
    format: (v) => `${v} MB`,
    ...appSetting("tiffCacheMb"),
  },
];

export const LABELING_SETTINGS: SettingDef[] = [
  {
    id: "labeling.propagateTrackLabels",
    page: "labeling",
    section: "Tracks",
    label: "Propagate track changes forward",
    description: "Changing an instance's track also changes it on later frames.",
    docs: "guides/tracks#propagating",
    alsoIn: "Tracks ▸ Propagate Track Labels · Shift+P",
    aliases: ["propagate track labels"],
    control: { kind: "toggle" },
    format: onOff,
    ...appSetting("propagateTrackLabels"),
  },
  {
    id: "labeling.placementMethod",
    page: "labeling",
    section: "New instances",
    label: "Placement method",
    description: "The starting pose of an instance added with Add Instance.",
    docs: "guides/labeling#placement-methods",
    alsoIn: "Labels ▸ Instance Placement Method",
    aliases: ["instance placement method", "init method", "copy prior frame", "copy predictions"],
    control: { kind: "select", options: PLACEMENT_OPTIONS },
    format: (v) => PLACEMENT_OPTIONS.find((o) => o.value === v)?.label ?? String(v),
    ...appSetting("instanceInitMethod"),
  },
  {
    id: "labeling.newNodeState",
    page: "labeling",
    section: "Skeleton",
    label: "New nodes on existing instances",
    description: "State given to a node added to a skeleton that already has instances.",
    docs: "guides/skeletons#editing-in-the-panel",
    alsoIn: "Skeleton panel ▸ New Node (remembers your last choice)",
    aliases: ["unlabeled", "absent", "add node", "new node"],
    control: { kind: "select", options: NEW_NODE_OPTIONS },
    format: (v) => NEW_NODE_OPTIONS.find((o) => o.value === v)?.label ?? String(v),
    ...appSetting("newNodeState"),
  },
];
