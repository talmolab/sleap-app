/**
 * Desktop: bring preferences back from the preferences file when this origin's
 * localStorage is new (the localhost port changed, or the WebView's data was
 * cleared). See `preferencesFile.ts` for the rules, and where the file is.
 *
 * Imported near the top of `main.tsx`, before anything that creates a store:
 * ES modules evaluate in import order and `persist` reads localStorage the
 * moment a store is created, so the restore has to land first. Must not
 * import any store.
 */

import { injectedPreferencesFile, PREFERENCES_FILE_PATH, restorePreferencesFromFile } from "@/lib/settings/preferencesFile";

const fileText = injectedPreferencesFile();
if (fileText !== null || (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window)) {
  try {
    const restored = restorePreferencesFromFile(fileText, localStorage);
    if (restored.length > 0) {
      console.info(`[preferences] restored from ${PREFERENCES_FILE_PATH}: ${restored.join(", ")}`);
    }
  } catch {
    // Storage blocked: the stores start from their defaults.
  }
}
