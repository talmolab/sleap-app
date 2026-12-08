/**
 * Files & export.
 *
 * Prompts that can remember an answer ("Always do this") have a row here
 * that shows "Ask each time" or the remembered answer. Export dialogs open on
 * the last choice made in them; their rows show and change that default.
 */

import { createElement } from "react";
import { useAppStore } from "@/stores/appStore";
import { clearVideoTranscodeCache } from "@/lib/menu/menuActions";
import { confirmDialog } from "@/stores/confirmStore";
import { VideoPathFixes } from "@/components/preferences/VideoPathFixes";
import { appSetting } from "../adapters";
import type { SelectOption, SettingDef } from "../types";

const onOff = (v: unknown) => (v ? "On" : "Off");
const labelOf = (opts: SelectOption[]) => (v: unknown) => opts.find((o) => o.value === v)?.label ?? String(v);

const SLP3_OPEN: SelectOption[] = [
  { value: "ask", label: "Ask each time" },
  { value: "keep", label: "Editable (asks if data would be lost)" },
  { value: "view", label: "View only" },
];
const DROP: SelectOption[] = [
  { value: "ask", label: "Ask each time" },
  { value: "merge", label: "Merge into this project" },
  { value: "newWindow", label: "Open in a new window" },
];
const LEGACY_VIDEO: SelectOption[] = [
  { value: "ask", label: "Ask each time" },
  { value: "always", label: "Always convert" },
  { value: "never", label: "Never convert" },
];
const PACKAGE_LEVEL: SelectOption[] = [
  { value: "user", label: "User labeled frames" },
  { value: "training", label: "Labeled + suggested frames" },
  { value: "full", label: "Labeled + predicted + suggested frames" },
];
const SLP_VERSION: SelectOption[] = [
  { value: "auto", label: "Auto (recommended)" },
  { value: "v3", label: "SLP 3.0" },
  { value: "v2", label: "SLP 2.x (SLEAP 1.x compatible)" },
];
const UNLABELED: SelectOption[] = [
  { value: "absent", label: "Save as absent" },
  { value: "error", label: "Refuse to export" },
];
const CLIP_QUALITY: SelectOption[] = [
  { value: "low", label: "Low (smallest file)" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "very-high", label: "Very high (largest file)" },
];

export const FILES_SETTINGS: SettingDef[] = [
  {
    id: "files.slpFormat3OpenAs",
    page: "files",
    section: "Opening projects",
    label: "Open SLP 3.0 files",
    description: "For files with parts SLEAP can't read. Editable still asks before losing any.",
    docs: "guides/import-export#opening-projects",
    alsoIn: "The Open SLP format 3.0 file prompt ▸ Always open View only",
    aliases: ["view only", "edit", "format 3", "remembered answer", "always do this"],
    control: { kind: "select", options: SLP3_OPEN },
    format: labelOf(SLP3_OPEN),
    ...appSetting("slpFormat3OpenAs"),
  },
  {
    id: "files.slpDropOnProject",
    page: "files",
    section: "Opening projects",
    label: "Dropping a project onto an open one",
    description: "What happens when you drag a different .slp onto a window in use.",
    docs: "guides/import-export#opening-projects",
    alsoIn: "The Add this project? prompt ▸ Always do this",
    aliases: ["drag and drop", "merge", "new window", "remembered answer", "always do this"],
    platform: "desktop",
    control: { kind: "select", options: DROP },
    format: labelOf(DROP),
    ...appSetting("slpDropOnProject"),
  },
  {
    id: "files.exportPackageLevel",
    page: "files",
    section: "Labels packages",
    label: "Frames to include",
    description: "Which frames a labels package holds unless you pick others.",
    docs: "guides/import-export#labels-packages",
    alsoIn: "Export Labels Package, Upload to SLEAP Share",
    aliases: ["package level", "suggested", "predictions", "export defaults"],
    control: { kind: "select", options: PACKAGE_LEVEL },
    format: labelOf(PACKAGE_LEVEL),
    ...appSetting("exportPackageLevel"),
  },
  {
    id: "files.packageImageFormat",
    page: "files",
    section: "Labels packages",
    label: "Frame image format",
    description: "How frames are stored inside .pkg.slp packages. JPEG files are smaller.",
    docs: "guides/import-export#labels-packages",
    alsoIn: "Export Labels Package, Extract Clip, Upload to SLEAP Share",
    aliases: ["png", "jpeg", "jpg", "package"],
    control: { kind: "select", options: [{ value: "png", label: "PNG (lossless)" }, { value: "jpg", label: "JPEG (smaller)" }] },
    format: (v) => (v === "jpg" ? "JPEG" : "PNG"),
    ...appSetting("packageImageFormat", {
      write: (v) => {
        const s = useAppStore.getState();
        s.setPackageImage({ format: v, quality: s.packageJpegQuality });
      },
    }),
  },
  {
    id: "files.packageJpegQuality",
    page: "files",
    section: "Labels packages",
    label: "JPEG quality",
    description: "Higher keeps more detail and makes larger files.",
    docs: "guides/import-export#labels-packages",
    control: { kind: "slider", min: 1, max: 100 },
    hidden: () => useAppStore.getState().packageImageFormat !== "jpg",
    ...appSetting("packageJpegQuality", {
      write: (v) => useAppStore.getState().setPackageImage({ format: "jpg", quality: v }),
    }),
  },
  {
    id: "files.exportSlpVersion",
    page: "files",
    section: "SLP format",
    label: "SLP format for copies and packages",
    description: "Auto writes SLP 2.x unless the project needs SLP 3.0.",
    docs: "guides/import-export#exporting",
    alsoIn: "File ▸ Export ▸ SLP Copy…, Export Labels Package, Upload to SLEAP Share",
    aliases: ["slp version", "2.x", "3.0", "sleap 1.x", "export defaults"],
    control: { kind: "select", options: SLP_VERSION },
    format: labelOf(SLP_VERSION),
    ...appSetting("exportSlpVersion"),
  },
  {
    id: "files.exportUnlabeledAs",
    page: "files",
    section: "SLP format",
    label: "Unlabeled points in SLP 2.x",
    description: "SLP 2.x can't store unlabeled points: save them hidden, or refuse.",
    docs: "guides/import-export#exporting",
    alsoIn: "File ▸ Export ▸ SLP Copy…",
    aliases: ["unlabeled", "absent"],
    control: { kind: "select", options: UNLABELED },
    format: labelOf(UNLABELED),
    hidden: () => useAppStore.getState().exportSlpVersion !== "v2",
    ...appSetting("exportUnlabeledAs"),
  },
  {
    id: "files.clipExportQuality",
    page: "files",
    section: "Clips",
    label: "Clip quality",
    description: "Bitrate of exported clips. Higher looks better and makes larger files.",
    docs: "guides/videos#exporting-a-labeled-clip",
    alsoIn: "File ▸ Export ▸ Labeled Clip (Video)… ▸ Quality",
    aliases: ["bitrate", "video export", "mp4", "export defaults"],
    control: { kind: "select", options: CLIP_QUALITY },
    format: labelOf(CLIP_QUALITY),
    ...appSetting("clipExportQuality"),
  },
  {
    id: "files.clipOpenWhenDone",
    page: "files",
    section: "Clips",
    label: "Open exported clips when done",
    description: "Plays the clip, or shows the folder when you export several.",
    docs: "guides/videos#exporting-a-labeled-clip",
    alsoIn: "File ▸ Export ▸ Labeled Clip (Video)… ▸ Open when done",
    platform: "desktop",
    control: { kind: "toggle" },
    format: onOff,
    ...appSetting("clipOpenWhenDone"),
  },
  {
    id: "files.extractClipOpenWhenDone",
    page: "files",
    section: "Clips",
    label: "Open extracted projects when done",
    description: "Opens the new project made by Extract Clip.",
    docs: "guides/import-export#labeled-clips",
    alsoIn: "Labels ▸ Extract Clip and Labels… ▸ Open the new project when done",
    platform: "desktop",
    control: { kind: "toggle" },
    format: onOff,
    ...appSetting("extractClipOpenWhenDone"),
  },
  {
    id: "files.legacyVideoConvert",
    page: "files",
    section: "Videos",
    label: "Legacy-codec videos",
    description: "Whether to make a playable copy of Xvid, WMV or MPEG-2 videos.",
    docs: "guides/videos#transcoding-desktop-only",
    alsoIn: "The Convert legacy video prompt ▸ Always do this",
    aliases: ["transcode", "xvid", "wmv", "codec", "remembered answer", "always do this"],
    platform: "desktop",
    control: { kind: "select", options: LEGACY_VIDEO },
    format: labelOf(LEGACY_VIDEO),
    ...appSetting("legacyVideoConvert"),
  },
  {
    id: "files.scrubProxy",
    page: "files",
    section: "Videos",
    label: "Local scrub copies for network videos",
    description: "A small local copy keeps scrubbing smooth over network drives.",
    docs: "guides/videos#playback",
    aliases: ["proxy", "network drive", "scrubbing", "scrub proxies"],
    platform: "desktop",
    apply: "newProjects",
    applyNote: "For videos opened from now on.",
    control: { kind: "toggle" },
    format: (v) => (v ? "On" : "Off"),
    ...appSetting("scrubProxyEnabled", { write: (v) => useAppStore.getState().setScrubProxyEnabled(v) }),
  },
  {
    id: "files.clearTranscodeCache",
    page: "files",
    section: "Videos",
    label: "Converted video cache",
    description: "Copies made when legacy-codec videos are converted to play.",
    docs: "guides/videos#transcoding-desktop-only",
    alsoIn: "File ▸ Clear Video Transcode Cache…",
    aliases: ["transcode", "cache", "disk space"],
    platform: "desktop",
    control: { kind: "action", buttonLabel: "Clear…", run: () => clearVideoTranscodeCache() },
  },
  {
    id: "files.videoPathFixes",
    page: "files",
    section: "Videos",
    label: "Video path fixes",
    description: "Folder moves SLEAP learned when you located a video, used to find others.",
    docs: "guides/videos#when-videos-move",
    aliases: ["prefix swap", "moved videos", "missing videos", "locate", "learned"],
    control: { kind: "custom", render: () => createElement(VideoPathFixes) },
  },
  {
    id: "files.clearRecentProjects",
    page: "files",
    section: "History",
    label: "Recent projects",
    description: "Projects listed under File ▸ Open Recent.",
    docs: "guides/import-export#recent-projects-desktop",
    alsoIn: "File ▸ Open Recent ▸ Clear Recent Projects",
    aliases: ["history", "open recent"],
    platform: "desktop",
    control: {
      kind: "action",
      buttonLabel: "Clear list…",
      run: async () => {
        const n = useAppStore.getState().recentProjects.length;
        if (n === 0) return;
        const ok = await confirmDialog({
          title: "Clear Recent Projects",
          message: `Remove ${n} project${n === 1 ? "" : "s"} from File ▸ Open Recent? The files themselves are not touched.`,
          confirmLabel: "Clear",
        });
        if (ok) useAppStore.getState().clearRecentProjects();
      },
    },
  },
];
