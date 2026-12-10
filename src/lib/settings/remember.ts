/**
 * Saving a prompt's answer as the user's default ("Always do this"), and
 * saying so with a way back: a toast "Saved as your default" whose action
 * opens Preferences at that setting.
 *
 * Kept free of the registry and the Preferences store at import time (they
 * are loaded when the toast's button is clicked), so the stores and readers
 * that ask these prompts can import it without a cycle.
 */

import { toast } from "@/lib/notify";
import { useAppStore, type AppState } from "@/stores/appStore";
import { REMEMBERED_ANSWER_SETTING, type RememberedAnswerKey } from "@/lib/promptDefaults";

async function openAt(id: string): Promise<void> {
  const { openPreferences } = await import("@/stores/preferencesStore");
  openPreferences({ id });
}

/** "Saved as your default · Change in Preferences". */
export function toastSavedDefault(settingId: string): void {
  toast("Saved as your default", {
    action: { label: "Change in Preferences", onClick: () => void openAt(settingId) },
  });
}

/**
 * A remembered answer was used instead of asking: say what happened, with a way
 * to change it. Toasts with the same `id` replace each other (several files at once).
 */
export function toastUsedDefault(text: string, settingId: string, id?: string): void {
  toast(text, {
    ...(id ? { id } : {}),
    action: { label: "Change", onClick: () => void openAt(settingId) },
  });
}

/** Store `value` as the answer to a prompt from now on, and say so. */
export function rememberAnswer<K extends RememberedAnswerKey>(key: K, value: AppState[K]): void {
  useAppStore.getState().set(key, value);
  toastSavedDefault(REMEMBERED_ANSWER_SETTING[key]);
}
