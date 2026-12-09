import type { SettingsPage, SettingsPageId } from "./types";

/** The Preferences window's pages, in sidebar order. */
export const SETTINGS_PAGES: readonly SettingsPage[] = [
  {
    id: "general",
    title: "General",
    intro: "Window layout, text size and hints.",
    guide: "guides/view#layout",
    guideTitle: "View & Display",
  },
  {
    id: "display",
    title: "Display",
    intro: "How poses, boxes and labels are drawn on every frame. Changes show on the canvas as you make them.",
    guide: "guides/view",
    guideTitle: "View & Display",
  },
  {
    id: "magnifier",
    title: "Magnifier & trails",
    intro: "The inset that follows a dragged node, and the trails drawn behind each track.",
    guide: "guides/tracks#trails",
    guideTitle: "Tracks ▸ Trails",
  },
  {
    id: "navigation",
    title: "Navigation & playback",
    intro: "How far the arrow keys jump, which frames they visit, the seekbar, and how much video is kept in memory.",
    guide: "guides/navigation",
    guideTitle: "Navigation",
  },
  {
    id: "labeling",
    title: "Labeling",
    intro: "Defaults used while you add and edit instances.",
    guide: "guides/labeling",
    guideTitle: "Labeling Instances",
  },
  {
    id: "shortcuts",
    title: "Keyboard shortcuts",
    intro: "Change, reset, import and export keyboard shortcuts.",
    guide: "reference/shortcuts#changing-shortcuts",
    guideTitle: "Keyboard Shortcuts",
  },
  {
    id: "files",
    title: "Files & export",
    intro: "Export defaults, and what SLEAP keeps about your files.",
    guide: "guides/import-export",
    guideTitle: "Import & Export",
  },
  {
    id: "compute",
    title: "Compute",
    intro: "Where jobs run, and the defaults each new training or inference run starts from. Jobs already running keep their settings.",
    guide: "guides/training",
    guideTitle: "Training",
  },
  {
    id: "accounts",
    title: "Accounts",
    intro: "Services SLEAP and its training tools sign in to. SLEAP keeps no copy of your Weights & Biases or Hugging Face key.",
    guide: "installation#accounts",
    guideTitle: "Installation ▸ Accounts",
  },
  {
    id: "connect",
    title: "Connect & sharing",
    intro: "How this device appears to workers, and sharing this computer.",
    guide: "guides/remote-compute",
    guideTitle: "Remote Compute",
  },
  {
    id: "updates",
    title: "Updates & environment",
    intro: "Release channels and the Python environment used for training and inference.",
    guide: "installation#release-channels",
    guideTitle: "Installation",
  },
  {
    id: "privacy",
    title: "Privacy & integrations",
    intro: "What SLEAP sends, and what may control it.",
    guide: "usage-data",
    guideTitle: "Usage Data",
  },
  {
    id: "advanced",
    title: "Advanced",
    intro: "Where your preferences are kept, and resetting them.",
    guide: "guides/preferences#where-preferences-are-kept",
    guideTitle: "Preferences",
  },
];

export function isSettingsPageId(id: unknown): id is SettingsPageId {
  return SETTINGS_PAGES.some((p) => p.id === id);
}

/** A page by id; the first page for an id this version doesn't have. */
export function getPage(id: SettingsPageId): SettingsPage {
  return SETTINGS_PAGES.find((p) => p.id === id) ?? SETTINGS_PAGES[0];
}
