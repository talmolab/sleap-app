/**
 * General ▸ "Show dismissed tips and prompts again": brings back what the
 * user turned off from inside a tip or prompt, after saying exactly what that
 * is:
 *
 * - the "set up training and inference" reminder (`packagesSetupNudgeDismissed`)
 * - failed Connect runs cleared from the sidebar queue (its localStorage list)
 * - remembered answers ("Always do this"), which go back to Ask each time,
 *   as one undo step in the Preferences window
 *
 * The usage-data notice is not one of them: whether to share usage data is a
 * privacy choice, made in Privacy & integrations.
 */

import { useAppStore } from "@/stores/appStore";
import { confirmDialog } from "@/stores/confirmStore";
import { usePreferencesStore } from "@/stores/preferencesStore";
import { toast } from "@/lib/notify";
import {
  REMEMBERED_ANSWER_KEYS,
  REMEMBERED_ANSWER_NAME,
  REMEMBERED_ANSWER_SETTING,
} from "@/lib/promptDefaults";
import { getSetting } from "./registry";

/** SidebarQueue's `DISMISSED_FAILED_RUNS_KEY` (kept here so the registry doesn't load the Connect UI). */
export const CONNECT_DISMISSED_FAILED_RUNS_KEY = "sleap-app:connect-dismissed-failed-runs";

function clearedFailedRuns(): number {
  try {
    const v = JSON.parse(localStorage.getItem(CONNECT_DISMISSED_FAILED_RUNS_KEY) ?? "[]") as unknown;
    return Array.isArray(v) ? v.length : 0;
  } catch {
    return 0;
  }
}

/** What would come back, one line each, e.g. "your answer for opening SLP 3.0 files (View only)". */
export function dismissedItems(): string[] {
  const s = useAppStore.getState();
  const items: string[] = [];
  for (const key of REMEMBERED_ANSWER_KEYS) {
    if (s[key] === "ask") continue;
    const def = getSetting(REMEMBERED_ANSWER_SETTING[key]);
    const shown = def?.format ? def.format(s[key]) : String(s[key]);
    items.push(`the question about ${REMEMBERED_ANSWER_NAME[key]} (now: ${shown})`);
  }
  if (s.packagesSetupNudgeDismissed) {
    items.push("the reminder to set up training and inference packages");
  }
  const runs = clearedFailedRuns();
  if (runs > 0) {
    items.push(`${runs} failed Connect run${runs === 1 ? "" : "s"} you cleared from the queue, if still recent`);
  }
  return items;
}

/** Bring everything in {@link dismissedItems} back. Returns how many kinds of thing came back. */
export async function showDismissedAgain(): Promise<number> {
  const s = useAppStore.getState();
  const answers = REMEMBERED_ANSWER_KEYS.filter((k) => s[k] !== "ask");
  let n = answers.length;
  if (answers.length > 0) {
    await usePreferencesStore.getState().applyMany(
      answers.map((k) => ({ id: REMEMBERED_ANSWER_SETTING[k], value: "ask" })),
      `Ask again: ${answers.map((k) => REMEMBERED_ANSWER_NAME[k]).join(", ")}`,
    );
  }
  if (s.packagesSetupNudgeDismissed) {
    useAppStore.getState().set("packagesSetupNudgeDismissed", false);
    n += 1;
  }
  if (clearedFailedRuns() > 0) {
    try {
      localStorage.removeItem(CONNECT_DISMISSED_FAILED_RUNS_KEY);
    } catch {
      /* storage blocked: nothing was saved to clear */
    }
    n += 1;
  }
  return n;
}

/** The General page's action: say what will come back, ask, then do it. */
export async function confirmAndShowDismissedAgain(): Promise<boolean> {
  const items = dismissedItems();
  if (items.length === 0) {
    toast("Nothing to bring back: no tips or prompts are dismissed.");
    return false;
  }
  const ok = await confirmDialog({
    title: "Show Dismissed Tips and Prompts",
    message:
      `This brings back:\n${items.map((i) => `• ${i}`).join("\n")}` +
      "\n\nYour usage-data choice is not changed.",
    confirmLabel: "Show again",
  });
  if (!ok) return false;
  await showDismissedAgain();
  toast.success("Dismissed tips and prompts will show again.");
  return true;
}
