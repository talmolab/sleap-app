/**
 * The app store's part of Preferences ▸ Advanced ▸ Reset all (the rest is in
 * lib/settings/reset.ts). The reset also puts keyboard shortcuts back
 * (`shortcutOverrides`; PyQt keeps those in shortcuts.yaml and resets them
 * from the Shortcuts dialog).
 *
 * PyQt SLEAP keeps its preferences in `preferences.yaml` (`sleap/prefs.py`),
 * which "Reset preferences to defaults..." rewrites with its defaults.
 * sleap-app keeps the same preferences in the persisted app store
 * (`PERSISTED_KEYS`).
 */

import { useAppStore, PERSISTED_KEYS, type AppState } from "@/stores/appStore";

/**
 * Persisted keys a preferences reset leaves alone. They are saved alongside the
 * preferences but are not display or navigation settings: the desktop update
 * channel and its branch, one-time prompts that would otherwise reappear, the choice whether
 * to share usage data, and data the user built up for specific projects (video
 * path fixes, track colors).
 */
export const KEPT_ON_PREFERENCES_RESET: readonly (keyof AppState)[] = [
  "updateChannel",
  "updateBranch",
  "updateChannelExplicitlySet",
  "hasOptedIntoLatestChannel",
  "packagesSetupNudgeDismissed",
  "shareUsageData",
  "usageDataNoticeSeen",
  "hasSeenLabelingHintsPrompt",
  "lastNotifiedAppUpdateVersion",
  "videoPrefixSwaps",
  "recentProjects",
  "trackColorOverrides",
];

/** The persisted keys that Reset Preferences to Defaults puts back. */
export function preferenceKeysToReset(): (keyof AppState)[] {
  return PERSISTED_KEYS.filter((k) => !KEPT_ON_PREFERENCES_RESET.includes(k));
}

/**
 * Put every resettable preference back to the value a fresh install starts
 * with. Takes effect immediately (the store is reactive), unlike PyQt, which
 * warns that some preferences only apply after a restart.
 */
export function resetPreferencesToDefaults(): void {
  const defaults = useAppStore.getInitialState();
  const patch: Partial<AppState> = {};
  for (const key of preferenceKeysToReset()) {
    // Copy so later edits to the live state never touch the defaults object.
    (patch as Record<string, unknown>)[key] = structuredClone(defaults[key]);
  }
  useAppStore.setState(patch);
  // The text-size CSS variable is only written by its own +/- handlers.
  if (typeof document !== "undefined") {
    document.documentElement.style.setProperty("--ui-scale", String(defaults.uiScale));
  }
}

