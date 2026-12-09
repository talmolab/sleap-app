/**
 * docs/reference/preferences.md is generated from the settings registry by
 * scripts/gen-preferences-docs.ts. This fails when the committed page no
 * longer matches the registry, so a new or changed setting can't ship with a
 * stale reference.
 */
import { describe, it, expect } from "../bun-test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REFERENCE_PATH, REGENERATE_COMMAND, renderPreferencesReference } from "../../scripts/gen-preferences-docs";

// Git may check the page out with CRLF line endings on Windows.
const lf = (s: string) => s.replace(/\r\n/g, "\n");

describe("preferences reference page", () => {
  it("matches the settings registry", async () => {
    const committed = lf(readFileSync(join(import.meta.dir, "..", "..", REFERENCE_PATH), "utf8"));
    const generated = await renderPreferencesReference();
    if (committed !== generated) {
      throw new Error(
        `${REFERENCE_PATH} is out of date with the settings registry (src/lib/settings). ` +
          `Regenerate it with \`${REGENERATE_COMMAND}\` and commit the result.`,
      );
    }
    expect(committed).toBe(generated);
  });

  it("lists every page that has settings, and links each documented setting", async () => {
    const { SETTINGS, pagesWithSettings } = await import("@/lib/settings/registry");
    const page = await renderPreferencesReference();
    for (const p of pagesWithSettings()) expect(page).toContain(`\n## ${p.title}\n`);
    for (const s of SETTINGS) {
      if (s.docs) expect(page).toContain(`](../${s.docs.split("#")[0]}.md`);
    }
  });
});
