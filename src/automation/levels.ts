/**
 * What AI agents may do in SLEAP, in levels the user turns on in Preferences ▸
 * Privacy & integrations. All are on unless the user turns one off. Every tool belongs to one level; AI agents see (tools/list) and can
 * call only the tools of levels that are on.
 */

export type Level = "look" | "navigate" | "suggest" | "edit" | "jobs";

export interface LevelInfo {
  id: Level;
  label: string;
  /** One line for the settings checkbox. */
  description: string;
  /** On for people who never change it. */
  defaultOn: boolean;
  /** Can't be turned off (AI agents need to see the project to do anything). */
  locked?: boolean;
  /** Has tools in this build (the settings list only shows these; a test keeps it in step with the registry). */
  ready: boolean;
}

export const LEVELS: LevelInfo[] = [
  {
    id: "look",
    label: "Look",
    description: "See the project, frames, labels and predictions.",
    defaultOn: true,
    locked: true,
    ready: true,
  },
  {
    id: "suggest",
    label: "Suggest",
    description: "Propose changes. Nothing changes until you accept them.",
    defaultOn: true,
    ready: true,
  },
  {
    id: "navigate",
    label: "Navigate",
    description: "Move your view: go to frames, select and zoom to instances, open panels, run Label QC, open a recent project.",
    defaultOn: true,
    ready: true,
  },
  {
    id: "edit",
    label: "Edit",
    description: "Change labels directly. Each change is one Undo step named after the AI agent.",
    defaultOn: true,
    ready: true,
  },
  {
    id: "jobs",
    label: "Run jobs",
    description: "Train, predict and save on this computer. SLEAP asks you before each one.",
    defaultOn: true,
    ready: true,
  },
];

export type LevelSwitches = Record<Level, boolean>;

export const DEFAULT_LEVELS: LevelSwitches = Object.fromEntries(LEVELS.map((l) => [l.id, l.defaultOn])) as LevelSwitches;

export const levelInfo = (id: Level): LevelInfo => LEVELS.find((l) => l.id === id)!;

/** The levels that are on (locked ones always), from saved switches that may predate a level. */
export function enabledLevels(saved: Partial<LevelSwitches> | null | undefined): Set<Level> {
  const on = new Set<Level>();
  for (const l of LEVELS) {
    if (l.locked || (saved?.[l.id] ?? l.defaultOn)) on.add(l.id);
  }
  return on;
}

/** The Environment panel's copy of the AI agent connection controls (`alsoIn` of their setting). */
export const AI_APPS_IN_ENVIRONMENT = "Environment panel ▸ AI Agents";
/** Where the user changes what AI agents may do (only Preferences has the levels). */
export const AI_APPS_WHERE = "Preferences ▸ Privacy & integrations";

/** What a call to a tool of a level that's off gets back. */
export function levelOffMessage(tool: string, level: Level): string {
  const label = levelInfo(level).label;
  return `"${tool}" needs "${label}" turned on in SLEAP (${AI_APPS_WHERE}). Ask the user to turn it on if they want you to do this, then start a new chat so you see its tools.`;
}
