/**
 * Writes docs/reference/preferences.md from the settings registry
 * (src/lib/settings): one table per Preferences page, with each setting's
 * name, what it does, its default, where else to change it, when a change
 * takes effect and whether it is desktop-only.
 *
 *   bun scripts/gen-preferences-docs.ts
 *
 * Run it after adding or changing a setting. tests/unit/preferencesReference.test.ts
 * fails while the committed page differs from what this script writes.
 *
 * The registry imports the app's zustand stores, which expect a browser, so
 * this registers happy-dom first (as the unit tests do) and loads the registry
 * afterwards. Nothing here depends on the machine it runs on: under bun the
 * app is never "desktop", and every value comes from a store's initial state,
 * not from anything saved.
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";

/** Where the page is written, relative to the repo root. */
export const REFERENCE_PATH = "docs/reference/preferences.md";

/** The command that rewrites the page. */
export const REGENERATE_COMMAND = "bun scripts/gen-preferences-docs.ts";

/** Text safe inside one Markdown table cell. */
function cell(text: string): string {
  return text.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

/** A registry docs value (`guides/view#color`) as a link from docs/reference/. */
function docsLink(docs: string): string {
  const [path, anchor] = docs.split("#");
  return `../${path.replace(/^\/+|\/+$/g, "")}.md${anchor ? `#${anchor}` : ""}`;
}

/** The page's Markdown, built from the registry as it is now. */
export async function renderPreferencesReference(): Promise<string> {
  const { SETTINGS, formatValue, pagesWithSettings } = await import("@/lib/settings/registry");
  const { isValueSetting } = await import("@/lib/settings/types");
  const { APPLY_BADGE, APPLY_TEXT } = await import("@/components/preferences/SettingRow");

  const out: string[] = [
    `<!-- Generated from src/lib/settings by scripts/gen-preferences-docs.ts. Don't edit by hand: change the registry, then run \`${REGENERATE_COMMAND}\`. -->`,
    "",
    "# Preferences Reference",
    "",
    "Every setting in the Preferences window (**File ▸ Preferences…**, ++cmd+comma++ /",
    "++ctrl+comma++), page by page, in the order the window lists them. How the",
    "window works — saving, undo, resetting, badges — is in the",
    "[Preferences guide](../guides/preferences.md).",
    "",
    "- **Default** is the value a fresh install starts with.",
    "- **Also in** is anywhere else in the app you can change the same setting;",
    "  a change in either place shows in both.",
    "- **Takes effect** is *Right away* unless the setting has a badge in the window.",
    "- **Desktop only** settings appear greyed out in the browser.",
    "",
  ];

  for (const page of pagesWithSettings()) {
    const defs = SETTINGS.filter((s) => s.page === page.id);
    out.push(`## ${page.title}`, "");
    const guide = page.guide ? ` See [${page.guideTitle ?? "the guide"}](${docsLink(page.guide)}).` : "";
    out.push(`${page.intro}${guide}`, "");
    out.push("| Setting | What it does | Default | Also in | Takes effect | Desktop only |");
    out.push("|---|---|---|---|---|---|");
    for (const def of defs) {
      const name = def.docs ? `[**${cell(def.label)}**](${docsLink(def.docs)})` : `**${cell(def.label)}**`;
      const notes: string[] = [];
      if (def.control.kind === "action") notes.push(`Button: **${def.control.buttonLabel}**`);
      if (def.confirm) notes.push("Asks first.");
      if (def.resettable === false && isValueSetting(def)) notes.push("Reset leaves it alone.");
      const what = [def.description, ...notes].join(" ");
      let dflt: string;
      let effect: string;
      if (isValueSetting(def)) {
        // An empty default means "not set yet" (filled in from this computer), not a value called "None".
        dflt = def.default === "" ? "—" : formatValue(def, def.default);
        const apply = def.apply ?? "live";
        const text = def.applyNote ?? APPLY_TEXT[apply];
        effect = apply === "live" ? text : `**${APPLY_BADGE[apply]}** — ${text}`;
      } else {
        dflt = "—";
        effect = "—";
      }
      out.push(
        `| ${name} | ${cell(what)} | ${cell(dflt)} | ${cell(def.alsoIn ?? "—")} | ${cell(effect)} | ${def.platform === "desktop" ? "Yes" : ""} |`,
      );
    }
    out.push("");
  }
  return out.join("\n");
}

if (import.meta.main) {
  const { GlobalRegistrator } = await import("@happy-dom/global-registrator");
  if (!(globalThis as { document?: unknown }).document) GlobalRegistrator.register();
  // What Vite would inject (the same values tests/setup.bun.ts sets).
  process.env.BASE_URL ??= "/";
  process.env.MODE ??= "test";
  process.env.DEV ??= "true";
  process.env.PROD ??= "";

  const file = join(import.meta.dir, "..", REFERENCE_PATH);
  writeFileSync(file, await renderPreferencesReference());
  console.log(`Wrote ${REFERENCE_PATH}`);
  // Stores may leave timers or listeners behind; the page is written, so stop.
  process.exit(0);
}
