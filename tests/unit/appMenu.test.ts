/**
 * The app menu definition (`buildAppMenu`), which the menu bar, Search Menus
 * and the native menu all render from.
 */
import { describe, it, expect } from "../bun-test";
import { buildAppMenu, type MenuSnapshot } from "@/lib/menu/appMenu";
import { searchableCommands } from "@/lib/menu/searchable";
import type { AppMenu, MenuNode, TopMenu } from "@/lib/menu/types";
import { menuUsageKey } from "@/lib/analytics";
import { isValidKey } from "@/lib/analytics/protocol";

const BASE: MenuSnapshot = {
  isTauri: true,
  shareUsageData: true,
  projectLoaded: true,
  hasProjectPath: true,
  recentProjects: [],
  videoNames: ["a.mp4", "b.mp4"],
  trackNames: ["mouse1", "mouse2"],
  hasInstance: true,
  hasBox: false,
  hasClipboardInstance: true,
  skeletonHasNodes: true,
  undoLabel: "Undo Move Node",
  redoLabel: null,
  navigationDomain: "all",
  sidebarCollapsed: false,
  fit: false,
  followSelection: false,
  actualSize: false,
  defaultToPan: false,
  placementMode: false,
  showInstances: true,
  showNonVisibleNodes: true,
  showOnlySelectedInstance: false,
  nonVisibleNodesScope: "all",
  showLabels: true,
  showTrackNames: true,
  showEdges: true,
  bboxDrawMode: false,
  samForBoxes: false,
  hasSelectedBbox: false,
  polygonToolMode: false,
  polygonDrawsMasks: false,
  maskPaintTool: null,
  brushSquare: false,
  roiPolyline: false,
  roiWholeVideo: true,
  hasSelectedRoi: false,
  hasSelectedMask: false,
  showInset: true,
  colorPredicted: false,
  hiddenPanels: [],
  instanceInitMethod: "best",
  frameIsNegative: false,
  hasFrameRange: false,
  totalLabeled: 3,
  totalInstances: 7,
  overlayModelCount: 0,
  overlayModelOutputs: false,
  propagateTrackLabels: true,
  seekbarHeaderGraph: "none",
  showSeekbarHeader: true,
};

function all(menu: AppMenu): MenuNode[] {
  const out: MenuNode[] = [];
  const walk = (nodes: MenuNode[]) => {
    for (const n of nodes) {
      out.push(n);
      if (n.kind === "submenu") walk(n.items);
    }
  };
  for (const top of menu) if (top.kind === "menu") walk(top.items);
  return out;
}

const find = (menu: AppMenu, id: string) => all(menu).find((n) => "id" in n && n.id === id);
const top = (menu: AppMenu, id: string) => menu.find((t) => t.id === id) as TopMenu;

describe("buildAppMenu", () => {
  it("has PyQt SLEAP's menus in order, without top-level Connect or Start Tutorial buttons", () => {
    expect(buildAppMenu(BASE).map((t) => t.label)).toEqual([
      "File", "Go", "View", "Labels", "Analyze", "Tracks", "Predict", "Help",
    ]);
    expect(buildAppMenu(BASE).every((t) => t.kind === "menu")).toBe(true);
  });

  it("puts Documentation at the top of Help, with Start Tutorial and Labeling Tips after it", () => {
    const menu = buildAppMenu(BASE);
    const helpItems = top(menu, "help").items;
    const helpIds = helpItems.flatMap((n) => ("id" in n ? [n.id] : []));
    expect(helpItems[0]).toMatchObject({ kind: "item", id: "help.docs", label: "Documentation" });
    expect(helpIds.slice(0, 3)).toEqual(["help.docs", "help.tutorial", "help.labelingTips"]);
    expect(find(menu, "help.tutorial")).toMatchObject({ kind: "item", label: "Start Tutorial" });
    expect(find(menu, "labels.hints")).toBeUndefined();
  });

  // One place to change each setting: what moved to Preferences isn't also a
  // menu toggle. The quick toggles stay.
  it("leaves the settings that moved to Preferences out of the menus", () => {
    for (const isTauri of [true, false]) {
      const menu = buildAppMenu({ ...BASE, isTauri });
      for (const id of [
        "view.sidebarLeft",
        "view.multiPanel",
        "view.scrubProxies",
        "help.hints",
        "file.resetPreferences",
        "file.preferencesDir",
      ]) {
        expect({ id, isTauri, found: !!find(menu, id) }).toEqual({ id, isTauri, found: false });
      }
      for (const id of [
        "view.showEdges",
        "view.nonVisibleNodesScope",
        "view.showOnlySelectedInstance",
        "view.textSize",
        "go.navigationDomain",
        "labels.placementMethod",
        "tracks.propagate",
        "tracks.seekbarHeader",
        "help.shareUsageData",
      ]) {
        expect({ id, found: !!find(menu, id) }).toEqual({ id, found: true });
      }
    }
  });

  it("streamlines the View menu with an Open View Panel shortcut at the top", async () => {
    const menu = buildAppMenu(BASE);
    const viewItems = top(menu, "view").items;
    expect(viewItems[0]).toMatchObject({
      kind: "item",
      id: "view.openPanel",
      label: "Open View Panel",
    });

    // Heavy styling/color/trail controls live in Preferences ▸ Display, not the View menu.
    for (const movedId of [
      "view.edgeStyle",
      "view.boldLines",
      "view.markerSize",
      "view.poseOpacity",
      "view.nodeLabelSize",
      "view.trailLength",
      "view.trailNode",
      "view.trailFade",
      "view.trailAlpha",
      "view.trailWidth",
      "view.palette",
      "view.distinctlyColor",
      "view.trackScores",
      "view.showMeanNodeScore",
      "view.showBboxes",
      "view.showCentroids",
      "view.showPoseBboxes",
      "view.crosshair",
      "view.temporalLoupe",
    ]) {
      expect(find(menu, movedId)).toBeUndefined();
    }

    // Clicking Open View Panel opens (and unhides) the View sidebar panel.
    const { useAppStore } = await import("@/stores/appStore");
    useAppStore.setState({
      sidebarCollapsed: true,
      sidebarOpenPanels: ["videos"],
      hiddenPanels: ["view"],
    });
    await (find(menu, "view.openPanel") as { run: () => void }).run();
    expect(useAppStore.getState().sidebarCollapsed).toBe(false);
    expect(useAppStore.getState().hiddenPanels).not.toContain("view");
    expect(useAppStore.getState().sidebarOpenPanels).toContain("view");
  });

  it("imports predictions through File ▸ Merge into Project, as legacy SLEAP does (no Predict item)", () => {
    // Legacy's "import predictions" action IS File ▸ Merge into Project...
    // (sleap/gui/app.py); its Predict menu has no import item. sleap-app used
    // to show a Predict ▸ Import Predictions... stub that only said "not yet
    // implemented" (audit bug B11).
    const menu = buildAppMenu(BASE);
    const labels = all(menu).map((n) => ("label" in n ? n.label : ""));
    expect(labels.some((l) => /import predictions/i.test(l))).toBe(false);
    expect(find(menu, "predict.importPredictions")).toBeUndefined();
    expect(top(menu, "file").items.map((n) => ("id" in n ? n.id : n.kind))).toContain("file.merge");
    expect(find(menu, "file.merge")).toMatchObject({ label: "Merge into Project..." });
  });

  it("has Panels under View, the clipboard and undo under Labels, Connect under Predict", () => {
    const menu = buildAppMenu(BASE);
    expect(find(menu, "view.panels")).toMatchObject({ kind: "submenu", label: "Panels" });
    expect(top(menu, "labels").items[0]).toMatchObject({ id: "labels.undo" });
    expect(find(menu, "labels.copyInstance")).toBeDefined();
    const predict = top(menu, "predict").items.map((n) => ("id" in n ? n.id : n.kind));
    expect(predict.slice(0, 3)).toEqual(["predict.training", "predict.inference", "predict.connect"]);
    expect(find(menu, "predict.connect")).toMatchObject({ label: "Connect (Remote Training / Inference)..." });
  });

  it("gives every node a unique id", () => {
    const ids = all(buildAppMenu(BASE)).flatMap((n) => ("id" in n ? [n.id] : []));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("uses only shortcuts made of known tokens", () => {
    const token = /^(\$mod|Shift|Alt|Control|Key[A-Z]|Digit\d|Arrow(Left|Right|Up|Down)|Bracket(Left|Right)|Backspace|Space|Backquote|Escape|Equal|Minus)$/;
    for (const n of all(buildAppMenu(BASE))) {
      if ((n.kind === "item" || n.kind === "check") && n.shortcut) {
        for (const t of n.shortcut.split("+")) expect(t).toMatch(token);
      }
    }
  });

  it("greys out project commands with no project", () => {
    const menu = buildAppMenu({ ...BASE, projectLoaded: false, hasInstance: false });
    expect(find(menu, "file.save")).toMatchObject({ enabled: false });
    expect(find(menu, "go.nextLabeled")).toMatchObject({ enabled: false });
    expect(find(menu, "file.open")).not.toMatchObject({ enabled: false });
    // Opening a bare video needs no project either.
    expect(find(menu, "file.openVideo")).toMatchObject({
      label: "Open Video...",
      shortcut: "$mod+Shift+KeyO",
    });
    expect(find(menu, "file.openVideo")).not.toMatchObject({ enabled: false });
  });

  it("names undo after the command, and disables redo with nothing to redo", () => {
    const menu = buildAppMenu(BASE);
    expect(find(menu, "labels.undo")).toMatchObject({ label: "Undo Move Node" });
    expect(find(menu, "labels.redo")).toMatchObject({ label: "Redo", enabled: false });
  });

  it("lists the project's videos and tracks, and drops track menus with no tracks", () => {
    const menu = buildAppMenu(BASE);
    expect(find(menu, "file.replaceVideo.1")).toMatchObject({ label: "b.mp4" });
    expect(find(menu, "tracks.setTrack.0")).toMatchObject({ label: "mouse1", shortcut: "$mod+Digit1" });
    const noTracks = buildAppMenu({ ...BASE, trackNames: [] });
    expect(find(noTracks, "tracks.setTrack")).toBeUndefined();
    expect(find(noTracks, "tracks.delete")).toBeUndefined();
  });

  it("only offers the desktop file commands on desktop", () => {
    expect(find(buildAppMenu(BASE), "file.reveal")).toBeDefined();
    expect(find(buildAppMenu({ ...BASE, isTauri: false }), "file.reveal")).toBeUndefined();
    expect(find(buildAppMenu(BASE), "file.openRecent")).toBeDefined();
    expect(find(buildAppMenu({ ...BASE, isTauri: false }), "file.openRecent")).toBeUndefined();
  });

  it("places Open Recent right after Open Project on desktop and reflects empty vs populated lists", async () => {
    const emptyMenu = buildAppMenu(BASE);
    const fileIds = top(emptyMenu, "file").items.map((n) => ("id" in n ? n.id : n.kind));
    expect(fileIds.indexOf("file.openRecent")).toBe(fileIds.indexOf("file.open") + 1);

    const emptySub = find(emptyMenu, "file.openRecent");
    expect(emptySub).toMatchObject({
      kind: "submenu",
      label: "Open Recent",
      enabled: false,
    });
    expect(find(emptyMenu, "file.openRecent.empty")).toMatchObject({
      kind: "item",
      label: "No Recent Projects",
      enabled: false,
    });
    expect(searchableCommands(emptyMenu).some((c) => c.id.startsWith("file.openRecent"))).toBe(false);

    const populated = buildAppMenu({
      ...BASE,
      recentProjects: [
        { path: "/Users/alice/exp1/labels.slp", name: "labels.slp", lastOpenedAt: 200 },
        { path: "/Users/alice/exp2/session.pkg.slp", name: "session.pkg.slp", lastOpenedAt: 100 },
      ],
    });
    const sub = find(populated, "file.openRecent");
    expect(sub?.kind).toBe("submenu");
    if (sub?.kind === "submenu") {
      expect(sub.enabled).not.toBe(false);
      expect(sub.items.map((n) => ("id" in n ? n.id : n.kind))).toEqual([
        "file.openRecent.0",
        "file.openRecent.1",
        "separator",
        "file.openRecent.clear",
      ]);
    }
    expect(find(populated, "file.openRecent.0")).toMatchObject({
      kind: "item",
      label: "labels.slp",
      title: "/Users/alice/exp1/labels.slp",
    });
    expect(find(populated, "file.openRecent.clear")).toMatchObject({
      kind: "item",
      label: "Clear Recent Projects",
    });

    // Analytics keys stay valid and never leak file names.
    for (const node of all(populated)) {
      if ("id" in node && node.kind !== "label") {
        expect(isValidKey(menuUsageKey(node.id))).toBe(true);
      }
    }
    expect(menuUsageKey("file.openRecent.0")).toBe("m:file.openRecent");

    // Searchable commands include populated recent items and Clear.
    const searchLabels = searchableCommands(populated).map((c) => `${c.group}: ${c.label}`);
    expect(searchLabels).toContain("File: Open Recent › labels.slp");
    expect(searchLabels).toContain("File: Open Recent › Clear Recent Projects");

    // Clicking Clear Recent Projects empties the store.
    const { useAppStore } = await import("@/stores/appStore");
    useAppStore.setState({
      recentProjects: [{ path: "/Users/alice/exp1/labels.slp", name: "labels.slp", lastOpenedAt: 200 }],
    });
    await (find(populated, "file.openRecent.clear") as { run: () => void }).run();
    expect(useAppStore.getState().recentProjects).toEqual([]);
  });

  it("reflects checked state", () => {
    const menu = buildAppMenu({ ...BASE, hiddenPanels: ["labelingTips"], fit: true });
    expect(find(menu, "view.fit")).toMatchObject({ checked: true });
    expect(top(menu, "labels").items.at(-1)).toMatchObject({ text: "3 labeled frames, 7 instances" });
  });
});

describe("Predict ▸ Training… / Inference…", () => {
  it("open the panel and ask it for its Full Configuration window", async () => {
    const { useAppStore } = await import("@/stores/appStore");
    for (const panel of ["training", "inference"] as const) {
      const item = find(buildAppMenu(BASE), `predict.${panel}`);
      if (item?.kind !== "item") throw new Error("missing");
      await item.run();
      expect(useAppStore.getState().configDialogRequest).toBe(panel);
      expect(useAppStore.getState().sidebarOpenPanels).toContain(panel);
    }
  });
});

describe("searchableCommands", () => {
  const cmds = searchableCommands(buildAppMenu(BASE));
  const labels = cmds.map((c) => `${c.group}: ${c.label}`);

  it("names nested commands by their path, without the trailing dots", () => {
    expect(labels).toContain("File: Export › Analysis CSV › All Videos");
    expect(labels).toContain("File: Save As");
  });

  it("lists each radio choice, marking the current one", () => {
    const template = cmds.find((c) => c.label === "Instance Placement Method: Template");
    const best = cmds.find((c) => c.label === "Instance Placement Method: Best");
    expect(template?.checked).toBe(false);
    expect(best?.checked).toBe(true);
  });

  it("includes every menu, Help items, View Panel shortcut, and the dynamic lists", () => {
    expect(new Set(cmds.map((c) => c.group))).toEqual(
      new Set(["File", "Go", "View", "Labels", "Analyze", "Tracks", "Predict", "Help"]),
    );
    expect(labels).toContain("Predict: Connect (Remote Training / Inference)");
    expect(labels.filter((l) => l.startsWith("Predict: Connect"))).toHaveLength(1);
    expect(labels).toContain("Help: Documentation");
    expect(labels).toContain("Help: Start Tutorial");
    expect(labels).toContain("Help: Keyboard Shortcuts");
    expect(labels).toContain("View: Open View Panel");
    expect(labels).toContain("Tracks: Delete Track › mouse2");
  });

  it("leaves out disabled commands and Search Menus itself", () => {
    expect(labels).not.toContain("Labels: Redo");
    expect(cmds.find((c) => c.id === "help.searchMenus")).toBeUndefined();
    expect(new Set(cmds.map((c) => c.id)).size).toBe(cmds.length);
  });

  it("has Labels ▸ Merge Instance after Delete Instance, on Shift+M (#merge-instance)", () => {
    const labels = top(buildAppMenu(BASE), "labels");
    const ids = labels.items.flatMap((n) => ("id" in n ? [n.id] : []));
    expect(ids.indexOf("labels.mergeInstance")).toBe(ids.indexOf("labels.deleteInstance") + 1);
    const item = find(buildAppMenu(BASE), "labels.mergeInstance");
    expect(item && "shortcut" in item ? item.shortcut : null).toBe("Shift+KeyM");
    const off = find(buildAppMenu({ ...BASE, hasInstance: false }), "labels.mergeInstance");
    expect(off && "enabled" in off ? off.enabled : null).toBe(false);
  });

  it("enables Labels ▸ Delete Instance for a selected box with no pose selected", () => {
    const enabled = (snap: Partial<typeof BASE>) => {
      const item = find(buildAppMenu({ ...BASE, ...snap }), "labels.deleteInstance");
      return item && "enabled" in item ? item.enabled : null;
    };
    expect(enabled({ hasInstance: false, hasBox: false })).toBe(false);
    expect(enabled({ hasInstance: false, hasBox: true })).toBe(true);
  });

  // PyQt lists Custom Instance Delete... right after Merge Instance (app.py:911).
  it("has Labels ▸ Custom Instance Delete... after Merge Instance", () => {
    const labels = top(buildAppMenu(BASE), "labels");
    const ids = labels.items.flatMap((n) => ("id" in n ? [n.id] : []));
    expect(ids.indexOf("labels.customDelete")).toBe(ids.indexOf("labels.mergeInstance") + 1);
    const item = find(buildAppMenu(BASE), "labels.customDelete");
    expect(item && "label" in item ? item.label : null).toBe("Custom Instance Delete...");
  });
});

describe("menu items that open Preferences", () => {
  // File ▸ Preferences… holds what PyQt kept in File (Reset preferences,
  // Open Preferences Directory), in the browser and on desktop.
  it("has File ▸ Preferences… in the browser and on desktop", () => {
    for (const isTauri of [true, false]) {
      expect(find(buildAppMenu({ ...BASE, isTauri }), "file.preferences")).toMatchObject({ kind: "item", label: "Preferences..." });
    }
  });

  // Step sizes are a preference, so the item works with no project open, and
  // lands on the setting itself.
  it("opens Go ▸ Frame Step Sizes… at the step size setting, even with no project", async () => {
    const { usePreferencesStore } = await import("@/stores/preferencesStore");
    usePreferencesStore.setState({ open: false, focusId: null });
    const item = find(buildAppMenu({ ...BASE, projectLoaded: false }), "go.frameStepSizes");
    if (item?.kind !== "item") throw new Error("missing");
    expect(item.enabled ?? true).toBe(true);
    await item.run();
    const s = usePreferencesStore.getState();
    expect(s.open).toBe(true);
    expect(s.page).toBe("navigation");
    expect(s.focusId).toBe("navigation.mediumStepSize");
  });

  it("opens Help ▸ Keyboard Shortcuts… at the shortcuts page", async () => {
    const { usePreferencesStore } = await import("@/stores/preferencesStore");
    usePreferencesStore.setState({ open: false, page: "display" });
    const item = find(buildAppMenu(BASE), "help.shortcuts");
    if (item?.kind !== "item") throw new Error("missing");
    await item.run();
    expect(usePreferencesStore.getState()).toMatchObject({ open: true, page: "shortcuts" });
  });
});

describe("Help ▸ Share Usage Data (PyQt parity)", () => {
  it("is a check item that reflects the setting, next to a link explaining it", () => {
    const on = find(buildAppMenu(BASE), "help.shareUsageData");
    expect(on).toMatchObject({ kind: "check", label: "Share Usage Data", checked: true });
    const off = find(buildAppMenu({ ...BASE, shareUsageData: false }), "help.shareUsageData");
    expect(off).toMatchObject({ checked: false });
    expect(find(buildAppMenu(BASE), "help.usageData")).toMatchObject({ kind: "item", label: "About Usage Data" });
  });

  it("toggles an explicit choice and retires the first-run notice", async () => {
    const { useAppStore } = await import("@/stores/appStore");
    useAppStore.setState({ shareUsageData: null, usageDataNoticeSeen: false });
    const item = () => find(buildAppMenu(BASE), "help.shareUsageData") as { run: () => void };

    item().run(); // unset means on, so the first click turns it off
    expect(useAppStore.getState().shareUsageData).toBe(false);
    expect(useAppStore.getState().usageDataNoticeSeen).toBe(true);

    item().run();
    expect(useAppStore.getState().shareUsageData).toBe(true);
  });
});

describe("menu usage counting", () => {
  it("counts an item by its id when it runs, wherever it is rendered", async () => {
    const { setAnalyticsClient } = await import("@/lib/analytics");
    const counted: string[] = [];
    setAnalyticsClient({ count: (key: string) => counted.push(key) } as never);
    try {
      const menu = buildAppMenu(BASE);
      await (find(menu, "help.shortcuts") as { run: () => void }).run();
      await (find(menu, "view.showLabels") as { run: () => void }).run();
      // Search Menus runs the same nodes, so it is counted too.
      await searchableCommands(menu).find((c) => c.id === "help.labelingTips")?.run();
      await (find(menu, "view.openPanel") as { run: () => void }).run();
      expect(counted).toEqual(["m:help.shortcuts", "m:view.showLabels", "m:help.labelingTips", "m:view.openPanel"]);
    } finally {
      setAnalyticsClient(null);
    }
  });

  it("counts a radio by its id, never by the chosen value", async () => {
    // Radio values can be user data (the trail node is a skeleton node name).
    const { setAnalyticsClient } = await import("@/lib/analytics");
    const counted: string[] = [];
    setAnalyticsClient({ count: (key: string) => counted.push(key) } as never);
    try {
      const radios = all(buildAppMenu(BASE)).filter((n) => n.kind === "radio");
      expect(radios.length).toBeGreaterThan(0);
      for (const radio of radios) {
        if (radio.kind === "radio") radio.select(radio.options[0].value);
      }
      expect(counted).toHaveLength(radios.length);
      for (const key of counted) expect(key).toMatch(/^m:[A-Za-z][A-Za-z0-9_.-]*$/);
    } finally {
      setAnalyticsClient(null);
    }
  });

  it("gives every countable node an id the service will keep as a key", () => {
    for (const node of all(buildAppMenu(BASE))) {
      if ("id" in node && node.kind !== "label") expect(isValidKey(menuUsageKey(node.id))).toBe(true);
    }
  });
});

describe("View ▸ display choices", () => {
  type Radio = Extract<MenuNode, { kind: "radio" }>;
  const scopeRadio = (snap: Partial<MenuSnapshot>) =>
    find(buildAppMenu({ ...BASE, ...snap }), "view.nonVisibleNodesScope.choice") as Radio;

  it("ticks whose non-visible nodes are drawn, and nothing while they are off", () => {
    expect(scopeRadio({ showNonVisibleNodes: true, nonVisibleNodesScope: "selected" }).value).toBe("selected");
    expect(scopeRadio({ showNonVisibleNodes: false, nonVisibleNodesScope: "selected" }).value).toBe("");
    expect(scopeRadio({}).options.map((o) => o.label)).toEqual(["All instances", "Selected instance only"]);
  });

  it("picking whose non-visible nodes to show turns them on", async () => {
    const { useAppStore } = await import("@/stores/appStore");
    useAppStore.setState({ showNonVisibleNodes: false, nonVisibleNodesScope: "all" });
    scopeRadio({ showNonVisibleNodes: false }).select("selected");
    expect(useAppStore.getState().showNonVisibleNodes).toBe(true);
    expect(useAppStore.getState().nonVisibleNodesScope).toBe("selected");
  });

  it("Show Only Selected Instance is a check that toggles the saved choice", async () => {
    const { useAppStore } = await import("@/stores/appStore");
    useAppStore.setState({ showOnlySelectedInstance: false });
    const node = find(buildAppMenu({ ...BASE, showOnlySelectedInstance: true }), "view.showOnlySelectedInstance");
    expect(node).toMatchObject({ kind: "check", checked: true });
    await (node as { run: () => void }).run();
    expect(useAppStore.getState().showOnlySelectedInstance).toBe(true);
  });
});
