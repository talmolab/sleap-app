import { getPage } from "./pageList";
import type { SettingDef } from "./types";

/** Everything a search can match for one setting: name, description, menu path, aliases, page and option names. */
export function searchText(def: SettingDef): string {
  const opts =
    def.control.kind === "select" && Array.isArray(def.control.options)
      ? def.control.options.map((o) => o.label).join(" ")
      : "";
  return [def.label, def.description, def.alsoIn ?? "", ...(def.aliases ?? []), getPage(def.page).title, opts]
    .join(" ")
    .toLowerCase();
}

/** Whether every word of `query` appears in the setting's searchable text. */
export function matchesQuery(def: SettingDef, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const text = searchText(def);
  return words.every((w) => text.includes(w));
}
