/**
 * The native menu bar's data (`toNativeSpec`) and click routing
 * (`runNativeMenuItem`), built from the shared app menu definition.
 */
import { describe, it, expect } from "../bun-test";
import { runNativeMenuItem, toAccelerator, toNativeSpec, type NativeNode } from "@/lib/menu/nativeMenu";
import { buildAppMenu } from "@/lib/menu/appMenu";
import { currentAppMenu, pickInputs, snapshotFrom } from "@/lib/menu/useAppMenu";
import { useAppStore } from "@/stores/appStore";
import { usePreferencesStore } from "@/stores/preferencesStore";
import { ownedShortcuts } from "@/lib/menu/useNativeMenu";
import type { AppMenu } from "@/lib/menu/types";

const calls: string[] = [];
const MENU: AppMenu = [
  {
    kind: "menu",
    id: "file",
    label: "File",
    items: [
      { kind: "item", id: "file.save", label: "Save", shortcut: "$mod+KeyS", run: () => void calls.push("save") },
      { kind: "item", id: "file.saveAs", label: "Save As...", shortcut: "$mod+Shift+KeyS", enabled: false, run: () => void calls.push("saveAs") },
      { kind: "separator" },
      { kind: "item", id: "file.quit", label: "Quit", shortcut: "$mod+KeyQ", run: () => void calls.push("quit") },
    ],
  },
  {
    kind: "menu",
    id: "go",
    label: "Go",
    items: [
      { kind: "item", id: "go.nextSuggestion", label: "Next Suggestion", shortcut: "Space", run: () => void calls.push("next") },
      { kind: "item", id: "go.lastInteracted", label: "Last Interacted Frame", shortcut: "$mod+KeyA", run: () => void calls.push("last") },
      {
        kind: "submenu",
        id: "go.more",
        label: "More",
        items: [
          { kind: "radio", id: "go.domain", value: "all", options: [{ value: "all", label: "All" }, { value: "labeled", label: "Labeled" }], select: (v) => void calls.push(`domain=${v}`) },
          { kind: "label", id: "go.count", text: "3 frames" },
        ],
      },
    ],
  },
  { kind: "menu", id: "predict", label: "Predict", items: [{ kind: "item", id: "predict.training", label: "Training...", run: () => {} }] },
  { kind: "action", id: "customAction", label: "Custom Action", searchGroup: "Help", run: () => void calls.push("customAction") },
  {
    kind: "menu",
    id: "help",
    label: "Help",
    items: [
      { kind: "item", id: "help.docs", label: "Documentation", run: () => {} },
      { kind: "item", id: "help.tutorial", label: "Start Tutorial", run: () => {} },
      { kind: "item", id: "help.about", label: "About", run: () => {} },
    ],
  },
];

const byId = (nodes: NativeNode[], id: string): NativeNode | undefined => {
  for (const n of nodes) {
    if ("id" in n && n.id === id) return n;
    if (n.kind === "submenu") {
      const inner = byId(n.items, id);
      if (inner) return inner;
    }
  }
  return undefined;
};

describe("toAccelerator", () => {
  it("turns ⌘ bindings into Tauri accelerators", () => {
    expect(toAccelerator("$mod+Shift+KeyS")).toBe("CmdOrCtrl+Shift+S");
    expect(toAccelerator("$mod+Digit3")).toBe("CmdOrCtrl+3");
    expect(toAccelerator("$mod+Shift+Backspace")).toBe("CmdOrCtrl+Shift+Backspace");
  });

  it("leaves bare keys, ⌥/⇧-only combos and text-editing keys to the app", () => {
    for (const b of ["Space", "KeyP", "Escape", "Alt+ArrowRight", "Shift+Space", "$mod+KeyZ", "$mod+KeyC", "$mod+KeyV", "$mod+KeyA"]) {
      expect(toAccelerator(b)).toBeUndefined();
    }
  });
});

describe("toNativeSpec", () => {
  const spec = toNativeSpec(MENU);
  const file = spec.menus.find((m) => m.id === "file")!.items;
  const go = spec.menus.find((m) => m.id === "go")!.items;

  it("keeps the menus, without the in-window buttons as menus", () => {
    expect(spec.menus.map((m) => m.id)).toEqual(["file", "go", "predict", "help"]);
  });

  it("gives ⌘ items accelerators and carries enabled state", () => {
    expect(byId(file, "file.save")).toMatchObject({ accelerator: "CmdOrCtrl+S", enabled: true });
    expect(byId(file, "file.saveAs")).toMatchObject({ enabled: false });
  });

  it("drops File ▸ Quit (the application menu has it) and the separator it leaves", () => {
    expect(byId(file, "file.quit")).toBeUndefined();
    expect(file.at(-1)?.kind).not.toBe("separator");
  });

  it("shows app-owned shortcuts as a hint after the label", () => {
    const next = byId(go, "go.nextSuggestion");
    expect(next).toMatchObject({ label: "Next Suggestion    Space" });
    expect(next && "accelerator" in next ? next.accelerator : undefined).toBeUndefined();
    expect(byId(go, "go.lastInteracted")).toMatchObject({ accelerator: undefined });
  });

  it("turns radio choices into check items and labels into disabled items", () => {
    expect(byId(go, "go.domain=all")).toMatchObject({ kind: "check", checked: true });
    expect(byId(go, "go.domain=labeled")).toMatchObject({ kind: "check", checked: false });
    expect(byId(go, "go.count")).toMatchObject({ kind: "item", label: "3 frames", enabled: false });
  });

  it("preserves Help order (Documentation first, Start Tutorial after) without injecting extra action copies", () => {
    const help = spec.menus.find((m) => m.id === "help")!.items;
    expect(help[0]).toMatchObject({ id: "help.docs", label: "Documentation" });
    expect(help[1]).toMatchObject({ id: "help.tutorial", label: "Start Tutorial" });
    expect(byId(help, "customAction")).toBeUndefined();
  });

  it("builds the real app menu cleanly with Documentation first in Help and Open View Panel in View", () => {
    const appSpec = toNativeSpec(currentAppMenu());
    expect(appSpec.menus.map((m) => m.id)).toEqual([
      "file", "go", "view", "labels", "analyze", "tracks", "predict", "help",
    ]);
    const help = appSpec.menus.find((m) => m.id === "help")!.items;
    expect(help[0]).toMatchObject({ id: "help.docs", label: "Documentation" });
    expect(help[1]).toMatchObject({ id: "help.tutorial", label: "Start Tutorial" });
    expect(byId(help, "help.hints")).toBeUndefined();
    expect(byId(help, "tutorial")).toBeUndefined();

    const labels = appSpec.menus.find((m) => m.id === "labels")!.items;
    expect(byId(labels, "labels.hints")).toBeUndefined();

    const predict = appSpec.menus.find((m) => m.id === "predict")!.items;
    expect(byId(predict, "predict.connect")).toBeDefined();
    expect(byId(predict, "connect")).toBeUndefined();

    const view = appSpec.menus.find((m) => m.id === "view")!.items;
    expect(view[0]).toMatchObject({ id: "view.openPanel", label: "Open View Panel" });
  });

  it("converts File ▸ Open Recent cleanly in both empty and populated desktop states", () => {
    const baseSnapshot = {
      ...snapshotFrom(pickInputs(useAppStore.getInitialState())),
      isTauri: true,
    };

    const emptyAppMenu = buildAppMenu({ ...baseSnapshot, recentProjects: [] });
    const emptyFile = toNativeSpec(emptyAppMenu).menus.find((m) => m.id === "file")!.items;
    expect(byId(emptyFile, "file.openRecent")).toMatchObject({
      kind: "submenu",
      label: "Open Recent",
      enabled: false,
    });
    expect(byId(emptyFile, "file.openRecent.empty")).toMatchObject({
      kind: "item",
      label: "No Recent Projects",
      enabled: false,
    });
    expect(runNativeMenuItem(emptyAppMenu, "file.openRecent.empty")).toBe(false);

    useAppStore.setState({
      recentProjects: [
        { path: "/Users/alice/a.slp", name: "a.slp", lastOpenedAt: 10 },
      ],
    });
    const fullAppMenu = buildAppMenu({
      ...baseSnapshot,
      recentProjects: useAppStore.getState().recentProjects,
    });
    const fullFile = toNativeSpec(fullAppMenu).menus.find((m) => m.id === "file")!.items;
    const recentSub = byId(fullFile, "file.openRecent");
    expect(recentSub).toMatchObject({
      kind: "submenu",
      label: "Open Recent",
      enabled: true,
    });
    if (recentSub?.kind === "submenu") {
      expect(recentSub.items).toEqual([
        { kind: "item", id: "file.openRecent.0", label: "a.slp", enabled: true, accelerator: undefined },
        { kind: "separator" },
        { kind: "item", id: "file.openRecent.clear", label: "Clear Recent Projects", enabled: true, accelerator: undefined },
      ]);
    }
    expect(runNativeMenuItem(fullAppMenu, "file.openRecent.clear")).toBe(true);
    expect(useAppStore.getState().recentProjects).toEqual([]);
  });
});

describe("runNativeMenuItem", () => {
  it("runs items, radio choices and top-level actions by id", () => {
    calls.length = 0;
    expect(runNativeMenuItem(MENU, "file.save")).toBe(true);
    expect(runNativeMenuItem(MENU, "go.domain=labeled")).toBe(true);
    expect(runNativeMenuItem(MENU, "customAction")).toBe(true);
    expect(runNativeMenuItem(MENU, "file.quit")).toBe(true); // from the application menu
    expect(calls).toEqual(["save", "domain=labeled", "customAction", "quit"]);
  });

  it("ignores disabled items and ids it doesn't know (system items)", () => {
    calls.length = 0;
    expect(runNativeMenuItem(MENU, "file.saveAs")).toBe(false);
    expect(runNativeMenuItem(MENU, "copy")).toBe(false);
    expect(calls).toEqual([]);
  });
});

describe("SLEAP ▸ Settings… (macOS application menu)", () => {
  // macOS keeps Preferences in the application menu as Settings… ⌘,; File
  // leaves it out so ⌘, belongs to one item, not two.
  it("moves File ▸ Preferences… to Settings… with ⌘, and owns that key once", () => {
    useAppStore.setState({ shortcutOverrides: {}, shortcutCaptureActive: false });
    const menu = currentAppMenu();
    const spec = toNativeSpec(menu);
    expect(spec.settings).toEqual({ label: "Settings…", accelerator: "CmdOrCtrl+Comma" });
    const file = spec.menus.find((m) => m.id === "file")!.items;
    expect(byId(file, "file.preferences")).toBeUndefined();
    const all = JSON.stringify(spec.menus);
    expect(all).not.toContain("CmdOrCtrl+Comma");
    expect(ownedShortcuts(menu).filter((k) => k === "$mod+Comma")).toHaveLength(1);
  });

  // Its key follows the user's Preferences shortcut, and goes away while
  // the shortcuts editor captures a key.
  it("follows the user's key and drops it while a key is captured", () => {
    useAppStore.setState({ shortcutOverrides: { preferences: ["$mod+Shift+KeyP"] } });
    expect(toNativeSpec(currentAppMenu()).settings?.accelerator).toBe("CmdOrCtrl+Shift+P");
    useAppStore.setState({ shortcutOverrides: {}, shortcutCaptureActive: true });
    expect(toNativeSpec(currentAppMenu()).settings?.accelerator).toBeUndefined();
    useAppStore.setState({ shortcutCaptureActive: false });
  });

  // A click on it runs File ▸ Preferences…, opening the window.
  it("opens the Preferences window", () => {
    usePreferencesStore.setState({ open: false });
    expect(runNativeMenuItem(currentAppMenu(), "file.preferences")).toBe(true);
    expect(usePreferencesStore.getState().open).toBe(true);
    usePreferencesStore.setState({ open: false });
  });
});
