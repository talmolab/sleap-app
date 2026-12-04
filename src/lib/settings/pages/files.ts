/** Files & export. */

import { useAppStore } from "@/stores/appStore";
import { clearVideoTranscodeCache } from "@/lib/menu/menuActions";
import { confirmDialog } from "@/stores/confirmStore";
import { appSetting } from "../adapters";
import type { SettingDef } from "../types";

export const FILES_SETTINGS: SettingDef[] = [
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
    id: "files.scrubProxy",
    page: "files",
    section: "Videos",
    label: "Local scrub copies for network videos",
    description: "A small local copy keeps scrubbing smooth over network drives.",
    docs: "guides/videos#playback",
    alsoIn: "View ▸ Create Local Scrub Proxies for Network Videos",
    aliases: ["proxy", "network drive", "scrubbing"],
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
