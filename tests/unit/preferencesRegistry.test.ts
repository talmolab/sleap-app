/**
 * The settings registry (src/lib/settings) and the Preferences window's
 * save tracking (src/stores/preferencesStore): every setting is well formed,
 * its docs link points at a real heading, and a change is applied, saved,
 * confirmed and undoable.
 */
import { describe, it, expect, beforeEach } from "../bun-test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { SETTINGS, getSetting, isModified, pagesWithSettings } from "@/lib/settings/registry";
import { SETTINGS_PAGES } from "@/lib/settings/pageList";
import { isValueSetting } from "@/lib/settings/types";
import { matchesQuery } from "@/lib/settings/search";
import { settingDocsUrl } from "@/lib/settings/docs";
import { changedResettable, listNames, resetPage } from "@/lib/settings/reset";
import { usePreferencesStore, verifySaved } from "@/stores/preferencesStore";
import { useAppStore, PREFERENCES_STORAGE_KEY } from "@/stores/appStore";

const DOCS = join(import.meta.dir, "..", "..", "docs");

/** Python-Markdown's default heading slug (mkdocs `toc`). */
function slugify(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/[\u0080-￿]/g, "")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .toLowerCase()
    .replace(/[-\s]+/g, "-");
}

function docsPages(): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const walk = (dir: string, rel: string) => {
    for (const name of readdirSync(dir)) {
      if (name.startsWith(".")) continue;
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full, rel ? `${rel}/${name}` : name);
      else if (name.endsWith(".md")) {
        const page = (rel ? `${rel}/` : "") + name.replace(/\.md$/, "");
        const anchors = new Set<string>();
        for (const line of readFileSync(full, "utf8").split("\n")) {
          const m = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
          if (m) anchors.add(slugify(m[1].replace(/`/g, "")));
        }
        out.set(page.replace(/\/index$/, ""), anchors);
      }
    }
  };
  walk(DOCS, "");
  return out;
}

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState(useAppStore.getInitialState());
  usePreferencesStore.setState({ history: [], toast: null, flash: null, saveError: null, pendingRestart: [] });
});

describe("settings registry", () => {
  it("gives every setting a unique id, a known page, a label and a short description", () => {
    const ids = new Set<string>();
    const pages = new Set(SETTINGS_PAGES.map((p) => p.id));
    for (const s of SETTINGS) {
      expect(ids.has(s.id)).toBe(false);
      ids.add(s.id);
      expect(pages.has(s.page)).toBe(true);
      expect(s.id.startsWith(`${s.page}.`)).toBe(true);
      expect(s.label.length).toBeGreaterThan(0);
      expect(s.description.length).toBeGreaterThan(0);
      // "One line, under 15 words."
      expect(s.description.split(/\s+/).length).toBeLessThanOrEqual(18);
    }
  });

  it("lists W&B, Hugging Face and SLEAP Share on the Accounts page", () => {
    expect(SETTINGS.filter((s) => s.page === "accounts").map((s) => s.id)).toEqual([
      "accounts.wandb",
      "accounts.huggingface",
      "accounts.sleapShare",
    ]);
  });

  it("only lists pages that have settings", () => {
    for (const p of pagesWithSettings()) expect(SETTINGS.some((s) => s.page === p.id)).toBe(true);
  });

  it("points every docs link at a page and heading that exist", () => {
    const pages = docsPages();
    const links = [
      ...SETTINGS.filter((s) => s.docs).map((s) => [s.id, s.docs as string]),
      ...SETTINGS_PAGES.filter((p) => p.guide).map((p) => [`page ${p.id}`, p.guide as string]),
    ];
    for (const [who, link] of links) {
      const [path, anchor] = link.split("#");
      const anchors = pages.get(path);
      expect({ who, link, page: anchors ? "found" : "missing" }).toEqual({ who, link, page: "found" });
      if (anchor) expect({ who, link, anchor: anchors!.has(anchor) }).toEqual({ who, link, anchor: true });
    }
  });

  it("starts every value setting at its default in a fresh store", () => {
    for (const s of SETTINGS) {
      if (!isValueSetting(s) || s.platform === "desktop") continue;
      expect({ id: s.id, modified: isModified(s) }).toEqual({ id: s.id, modified: false });
    }
  });

  it("finds settings by description, menu path and old names", () => {
    const find = (q: string) => SETTINGS.filter((s) => matchesQuery(s, q)).map((s) => s.id);
    expect(find("frame step sizes")).toContain("navigation.mediumStepSize");
    expect(find("wedge")).toContain("display.edgeStyle");
    expect(find("View ▸ Show Edges")).toContain("display.showEdges");
    expect(find("telemetry")).toContain("privacy.shareUsageData");
    expect(find("zzz nothing")).toEqual([]);
  });

  it("builds docs links on the app's docs version", () => {
    expect(settingDocsUrl("guides/view#color", "https://app.sleap.ai/docs/main/")).toBe(
      "https://app.sleap.ai/docs/main/guides/view/#color",
    );
    expect(settingDocsUrl("usage-data", "https://x/docs/stable")).toBe("https://x/docs/stable/usage-data/");
  });
});

describe("changing a preference", () => {
  it("applies it, saves it, and says so", async () => {
    const err = await usePreferencesStore.getState().applySetting("display.markerSize", 7);
    expect(err).toBeNull();
    expect(useAppStore.getState().markerSize).toBe(7);
    const saved = JSON.parse(localStorage.getItem(PREFERENCES_STORAGE_KEY) as string).state.markerSize;
    expect(saved).toBe(7);
    const st = usePreferencesStore.getState();
    expect(st.flash).toMatchObject({ id: "display.markerSize", ok: true });
    expect(st.lastSavedAt).not.toBeNull();
    expect(st.saveError).toBeNull();
    expect(st.toast?.text).toBe("Marker size: 4 px → 7 px");
    expect(isModified(getSetting("display.markerSize")!)).toBe(true);
  });

  it("refuses an invalid value and leaves the old one in force", async () => {
    const err = await usePreferencesStore.getState().applySetting("navigation.mediumStepSize", 0);
    expect(err).toMatch(/whole number/);
    expect(useAppStore.getState().mediumStepSize).toBe(10);
    expect(usePreferencesStore.getState().history).toHaveLength(0);
  });

  it("undoes the last change", async () => {
    const st = usePreferencesStore.getState();
    await st.applySetting("display.edgeStyle", "Wedge");
    await st.applySetting("display.predictedEdgesDashed", true);
    await usePreferencesStore.getState().undo();
    expect(useAppStore.getState().predictedEdgesDashed).toBe(false);
    expect(useAppStore.getState().edgeStyle).toBe("Wedge");
    expect(usePreferencesStore.getState().toast?.text).toMatch(/^Undone: Dashed prediction edges/);
  });

  it("switches AI permission levels through the AI connector store", async () => {
    const { useAiConnectorStore } = await import("@/stores/aiConnectorStore");
    // Every level starts on.
    expect(getSetting("privacy.aiLevel.edit")?.get?.()).toBe(true);
    await usePreferencesStore.getState().applySetting("privacy.aiLevel.edit", false);
    expect(useAiConnectorStore.getState().levels.edit).toBe(false);
    expect(getSetting("privacy.aiLevel.edit")?.get?.()).toBe(false);
    // Look is always on, so it has no row.
    expect(getSetting("privacy.aiLevel.look")).toBeUndefined();
  });

  it("goes through a store's own setter where it has one", async () => {
    await usePreferencesStore.getState().applySetting("navigation.seekbarHeaderGraph", "tracking-score");
    // Tracking score has no "sum": the reduction follows the graph, as the seekbar picker does.
    expect(useAppStore.getState().seekbarHeaderReduction).toBe("min");
  });

  it("reports a failed save instead of claiming it worked", async () => {
    // Storage refusing writes (private browsing, full or blocked storage).
    const refusing = {
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      getItem: () => null,
      removeItem: () => {},
    } as unknown as Storage;
    expect(verifySaved(getSetting("display.markerSize")!, refusing)).toMatch(/isn't letting SLEAP save/);
    // A saved copy that doesn't match the live value is not reported as saved either.
    const stale = { setItem: () => {}, removeItem: () => {}, getItem: () => JSON.stringify({ state: { markerSize: 99 } }) } as unknown as Storage;
    expect(verifySaved(getSetting("display.markerSize")!, stale)).toMatch(/doesn't match/);
  });
});

describe("resetting", () => {
  it("resets one page as one undo step, leaving other pages alone", async () => {
    const st = usePreferencesStore.getState();
    await st.applySetting("display.markerSize", 9);
    await st.applySetting("display.palette", Object.keys((await import("@/lib/colorPalettes")).PALETTES)[1]);
    await st.applySetting("navigation.largeStepSize", 50);
    expect(changedResettable("display").map((d) => d.id).sort()).toEqual(["display.markerSize", "display.palette"]);
    expect(await resetPage("display")).toBe(2);
    expect(useAppStore.getState().markerSize).toBe(4);
    expect(useAppStore.getState().largeStepSize).toBe(50);
    await usePreferencesStore.getState().undo();
    expect(useAppStore.getState().markerSize).toBe(9);
  });

  it("lists names readably", () => {
    expect(listNames([{ label: "A" }])).toBe("A");
    expect(listNames([{ label: "A" }, { label: "B" }, { label: "C" }])).toBe("A, B and C");
    expect(listNames([1, 2, 3, 4, 5].map((n) => ({ label: `S${n}` })), 3)).toBe("S1, S2, S3 and 2 more");
  });
});

describe("opening the window", () => {
  it("opens at a setting's page and highlights it", () => {
    usePreferencesStore.getState().openPreferences({ id: "navigation.domain" });
    const st = usePreferencesStore.getState();
    expect(st.open).toBe(true);
    expect(st.page).toBe("navigation");
    expect(st.focusId).toBe("navigation.domain");
    st.closePreferences();
  });
});
