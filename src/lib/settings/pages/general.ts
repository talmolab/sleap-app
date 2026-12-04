/** General, Navigation & playback, and Labeling. */

import { useAppStore } from "@/stores/appStore";
import { GRAPH_SPECS, getGraphSpec, reconcileReduction, type StatisticGraphType } from "@/lib/statisticSeries";
import { isValidStepSize, MAX_STEP_SIZE } from "@/lib/shortcuts";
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
    alsoIn: "View ▸ Sidebar on Left",
    aliases: ["sidebar", "dock"],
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
    alsoIn: "View ▸ Allow Multiple Panels",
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
    alsoIn: "Help ▸ Show Hints During Labeling",
    aliases: ["tips"],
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

const NAV_DOMAINS = [
  { value: "all", label: "All frames" },
  { value: "labeled", label: "Labeled frames only" },
  { value: "suggested", label: "Suggested frames only" },
  { value: "imaged", label: "Frames with images only" },
];

export const NAVIGATION_SETTINGS: SettingDef[] = [
  {
    id: "navigation.mediumStepSize",
    page: "navigation",
    section: "Arrow keys",
    label: "Medium step",
    description: "Frames jumped by Ctrl+Left and Ctrl+Right (⌘ on macOS).",
    docs: "guides/navigation#moving-between-frames",
    alsoIn: "Go ▸ Frame Step Sizes…",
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
    docs: "guides/navigation#moving-between-frames",
    alsoIn: "Go ▸ Frame Step Sizes…",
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
];
