/**
 * Prompts that remember an answer ("Always do this"), export defaults, video
 * path fixes, "Show dismissed tips and prompts again", and exporting /
 * importing preferences (src/lib/settings: remember, dismissed, transfer).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "../bun-test";
import { render, screen, fireEvent, cleanup, act, waitFor } from "@testing-library/react";
import type { Format3Summary } from "@talmolab/sleap-io.js";

const toastFn = vi.fn();
vi.mock("@/lib/notify", () => ({
  toast: Object.assign(toastFn, { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }),
  dismiss: vi.fn(),
}));

// Dropping a .slp onto an open project (desktop window plumbing stubbed).
const opened: string[] = [];
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "main" }) }));
vi.mock("@/lib/windowRouting", () => ({
  planSlpDrop: () => ({ kind: "confirmNewWindow" }),
  resolveOpen: async () => ({ kind: "notOpen" }),
  openOrFocusPath: async (p: string) => {
    opened.push(p);
  },
  focusWindow: async () => {},
}));

const executed: unknown[] = [];
vi.mock("@/commands/CommandContext", () => ({
  commandContext: {
    execute: async (_cmd: unknown, p?: unknown) => {
      executed.push(p);
    },
  },
}));

let confirmAnswer = true;
const confirmMessages: string[] = [];
vi.mock("@/stores/confirmStore", () => ({
  confirmDialog: async (req: { message: string }) => {
    confirmMessages.push(req.message);
    return confirmAnswer;
  },
}));

const { useAppStore, PREFERENCES_STORAGE_KEY } = await import("@/stores/appStore");
const { usePreferencesStore } = await import("@/stores/preferencesStore");
const { useTranscodePromptStore } = await import("@/stores/transcodePromptStore");
const { useSlpFormatStore } = await import("@/stores/slpFormatStore");
const { useChoiceStore } = await import("@/stores/choiceStore");
const { askFormat3Access } = await import("@/lib/slpAccess");
const { routeSlpDrop } = await import("@/lib/slpDrop");
const { TranscodeConfirmDialog } = await import("@/components/dialogs/TranscodeConfirmDialog");
const { SlpFormatDialog } = await import("@/components/dialogs/SlpFormatDialog");
const { ChoiceDialog } = await import("@/components/dialogs/ChoiceDialog");
const { ExportPackageDialog } = await import("@/components/dialogs/ExportPackageDialog");
const { SaveSlpCopyDialog } = await import("@/components/dialogs/SaveSlpCopyDialog");
const { savedSlpFormatChoice, rememberSlpFormatChoice } = await import("@/components/dialogs/SlpFormatFields");
const { VideoPathFixes } = await import("@/components/preferences/VideoPathFixes");
const { getSetting } = await import("@/lib/settings/registry");
const { changedResettable } = await import("@/lib/settings/reset");
const { CONNECT_DISMISSED_FAILED_RUNS_KEY, dismissedItems, confirmAndShowDismissedAgain } = await import(
  "@/lib/settings/dismissed"
);
const { DISMISSED_FAILED_RUNS_KEY } = await import("@/components/connect/SidebarQueue");
const transfer = await import("@/lib/settings/transfer");
const { useManagedWorkerStore } = await import("@/stores/managedWorkerStore");
const { useEnvironmentStore } = await import("@/stores/environmentStore");

const SUMMARY: Format3Summary = {
  formatId: 3,
  unlabeledPoints: 0,
  unlabeledUserPoints: 0,
  unlabeledPredictedPoints: 0,
  metadataKeys: { instances: [], frames: [], bboxes: [] },
  unknownColumns: [],
  unreadTables: ["events"],
  lossless: false,
};

/** The "Saved as your default" toast, with its Change in Preferences action. */
function savedDefaultToast(): { label: string; onClick: () => void } | undefined {
  const call = toastFn.mock.calls.find((c) => c[0] === "Saved as your default");
  return (call?.[1] as { action: { label: string; onClick: () => void } } | undefined)?.action;
}

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState(useAppStore.getInitialState());
  usePreferencesStore.setState({ open: false, history: [], toast: null, flash: null, saveError: null });
  useManagedWorkerStore.setState({ networkScope: "local", closeToTray: useManagedWorkerStore.getInitialState().closeToTray });
  toastFn.mockClear();
  opened.length = 0;
  confirmMessages.length = 0;
  confirmAnswer = true;
});
afterEach(() => cleanup());

describe("legacy-codec video prompt", () => {
  it("asks by default, and Always do this saves the answer and says where to change it", async () => {
    render(<TranscodeConfirmDialog />);
    let answer: boolean | undefined;
    act(() => {
      void useTranscodePromptStore.getState().confirm("/v/a.avi", "a.avi", "mpeg4").then((a) => (answer = a));
    });
    fireEvent.click(await screen.findByRole("checkbox", { name: "Always do this" }));
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    await waitFor(() => expect(answer).toBe(false));
    expect(useAppStore.getState().legacyVideoConvert).toBe("never");
    const action = savedDefaultToast();
    expect(action?.label).toBe("Change in Preferences");
    await act(async () => {
      action!.onClick();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(usePreferencesStore.getState().open).toBe(true);
    expect(usePreferencesStore.getState().focusId).toBe("files.legacyVideoConvert");
  });

  it("answers from the remembered choice without showing the dialog", async () => {
    useAppStore.setState({ legacyVideoConvert: "always" });
    expect(await useTranscodePromptStore.getState().confirm("/v/b.avi", "b.avi", "wmv3")).toBe(true);
    expect(useTranscodePromptStore.getState().pending).toBeNull();
    useAppStore.setState({ legacyVideoConvert: "never" });
    expect(await useTranscodePromptStore.getState().confirm("/v/c.avi", "c.avi", "wmv3")).toBe(false);
  });

  it("answering without the box ticked remembers nothing", async () => {
    const p = useTranscodePromptStore.getState().confirm("/v/d.avi", "d.avi", "mpeg4");
    useTranscodePromptStore.getState().respond(true);
    expect(await p).toBe(true);
    expect(useAppStore.getState().legacyVideoConvert).toBe("ask");
    expect(savedDefaultToast()).toBeUndefined();
  });
});

describe("SLP 3.0 open prompt", () => {
  it("remembers View only from the dialog's checkbox", async () => {
    render(<SlpFormatDialog />);
    let access: unknown;
    act(() => {
      void askFormat3Access(SUMMARY, "x.slp", "open").then((a) => (access = a));
    });
    fireEvent.click(await screen.findByRole("checkbox", { name: "Always open View only" }));
    fireEvent.click(screen.getByRole("button", { name: "View only" }));
    await waitFor(() => expect(access).toBe("view"));
    expect(useAppStore.getState().slpFormat3OpenAs).toBe("view");
    expect(savedDefaultToast()).toBeTruthy();
  });

  it("opens with the remembered answer without asking, and says so", async () => {
    useAppStore.setState({ slpFormat3OpenAs: "keep" });
    expect(await askFormat3Access({ ...SUMMARY, unreadTables: [] }, "x.slp", "open")).toBe("keep");
    expect(useSlpFormatStore.getState().prompt).toBeNull();
    expect(String(toastFn.mock.calls[0]?.[0])).toMatch(/for editing, your default/);
    useAppStore.setState({ slpFormat3OpenAs: "view" });
    expect(await askFormat3Access(SUMMARY, "x.slp", "open")).toBe("view");
    expect(useSlpFormatStore.getState().prompt).toBeNull();
  });

  // Saving such a file drops its unread tables: each file must be asked about.
  it("a remembered Edit still asks for a file with unread tables, naming what would be dropped", async () => {
    useAppStore.setState({ slpFormat3OpenAs: "keep" });
    render(<SlpFormatDialog />);
    let access: unknown;
    act(() => {
      void askFormat3Access({ ...SUMMARY, unreadTables: ["events", "event_types"] }, "x.slp", "open").then(
        (a) => (access = a),
      );
    });
    const drops = await screen.findByTestId("slp-format-drops");
    expect(drops.textContent).toContain("events, event_types");
    expect(access).toBeUndefined();
    fireEvent.click(screen.getByRole("button", { name: "Edit (drop unread tables)" }));
    await waitFor(() => expect(access).toBe("keep"));
  });

  it("Edit is never remembered from a file with unread tables", async () => {
    render(<SlpFormatDialog />);
    act(() => void askFormat3Access(SUMMARY, "x.slp", "open"));
    fireEvent.click(await screen.findByRole("checkbox", { name: "Always open View only" }));
    const edit = screen.getByRole("button", { name: "Edit (drop unread tables)" });
    expect((edit as HTMLButtonElement).disabled).toBe(true);
    // Nor when something answers the prompt directly.
    await act(async () => useSlpFormatStore.getState().respond("keep", true));
    expect(useAppStore.getState().slpFormat3OpenAs).toBe("ask");
    expect(savedDefaultToast()).toBeUndefined();
  });

  it("still asks before merging, whatever the open default", async () => {
    useAppStore.setState({ slpFormat3OpenAs: "view" });
    const p = askFormat3Access(SUMMARY, "x.slp", "merge");
    expect(useSlpFormatStore.getState().prompt?.kind).toBe("merge");
    useSlpFormatStore.getState().respond("keep", true);
    expect(await p).toBe("keep");
    expect(useAppStore.getState().slpFormat3OpenAs).toBe("view");
  });
});

describe("dropping a project onto an open one", () => {
  beforeEach(() => useAppStore.setState({ projectLoaded: true }));

  it("remembers Open in new window", async () => {
    render(<ChoiceDialog />);
    const done = routeSlpDrop("/p/other.slp");
    fireEvent.click(await screen.findByRole("checkbox", { name: "Always do this" }));
    fireEvent.click(screen.getByRole("button", { name: "Open in new window" }));
    await done;
    expect(opened).toEqual(["/p/other.slp"]);
    expect(useAppStore.getState().slpDropOnProject).toBe("newWindow");
    expect(savedDefaultToast()).toBeTruthy();
  });

  it("uses the remembered answer without asking", async () => {
    useAppStore.setState({ slpDropOnProject: "merge" });
    await routeSlpDrop("/p/other.slp");
    expect(useChoiceStore.getState().request).toBeNull();
    expect(useAppStore.getState().mergeProjectDialogOpen).toBe(true);
    expect(opened).toEqual([]);
  });

  it("Cancel never remembers, even with the box ticked", async () => {
    const done = routeSlpDrop("/p/other.slp");
    await waitFor(() => expect(useChoiceStore.getState().request).not.toBeNull());
    useChoiceStore.getState().respond(null, true);
    await done;
    expect(useAppStore.getState().slpDropOnProject).toBe("ask");
  });
});

describe("remembered answers in Preferences", () => {
  it("each has a row that shows Ask each time or the answer, and Reset puts it back to Ask", async () => {
    const st = usePreferencesStore.getState();
    for (const [id, value, shown] of [
      ["files.legacyVideoConvert", "always", "Always convert"],
      ["files.slpFormat3OpenAs", "keep", "Editable (asks if data would be lost)"],
      ["files.slpDropOnProject", "newWindow", "Open in a new window"],
    ] as const) {
      const def = getSetting(id)!;
      expect(def.format!(def.default)).toBe("Ask each time");
      expect(await st.applySetting(id, value)).toBeNull();
      expect(def.format!(def.get!())).toBe(shown);
    }
    const saved = JSON.parse(localStorage.getItem(PREFERENCES_STORAGE_KEY)!).state;
    expect(saved.slpFormat3OpenAs).toBe("keep");
    expect(changedResettable("files").map((d) => d.id)).toContain("files.slpFormat3OpenAs");
  });

  it("an unknown saved value loads as Ask", async () => {
    localStorage.setItem(
      PREFERENCES_STORAGE_KEY,
      JSON.stringify({ state: { slpFormat3OpenAs: "bogus", exportSlpVersion: "v9", clipOpenWhenDone: "yes" }, version: 0 }),
    );
    await useAppStore.persist.rehydrate();
    expect(useAppStore.getState().slpFormat3OpenAs).toBe("ask");
    expect(useAppStore.getState().exportSlpVersion).toBe("auto");
    expect(useAppStore.getState().clipOpenWhenDone).toBe(true);
  });
});

describe("export defaults", () => {
  it("Export Labels Package opens on the saved level and SLP format, and stores what was exported", async () => {
    useAppStore.setState({
      labels: { videos: [], labeledFrames: [], suggestions: [] } as never,
      exportPackageLevel: "full",
      exportSlpVersion: "v3",
    });
    executed.length = 0;
    render(<ExportPackageDialog open={true} onOpenChange={() => {}} />);
    expect(screen.getByRole("radio", { name: /Labeled \+ predicted \+ suggested/ }).getAttribute("aria-checked")).toBe(
      "true",
    );
    fireEvent.click(screen.getByRole("radio", { name: /^User labeled frames/ }));
    fireEvent.click(screen.getByText("Export"));
    await waitFor(() => expect(executed.length).toBe(1));
    expect(executed[0]).toMatchObject({ slpVersion: "v3" });
    expect(useAppStore.getState().exportPackageLevel).toBe("user");
  });

  it("SLP Copy opens on the default, but a format the caller asked for isn't saved as one", () => {
    rememberSlpFormatChoice({ slpVersion: "v2", unlabeledAs: "error" });
    expect(savedSlpFormatChoice()).toEqual({ slpVersion: "v2", unlabeledAs: "error" });
    useAppStore.setState({ labels: { videos: [], labeledFrames: [], suggestions: [] } as never, filename: "p.slp" });
    render(<SaveSlpCopyDialog />);
    act(() => useSlpFormatStore.getState().openSaveSlpCopyDialog());
    expect(screen.getByRole("radio", { name: /SLP 2\.x \(SLEAP 1\.x compatible\)/ }).getAttribute("aria-checked")).toBe(
      "true",
    );
    act(() => useSlpFormatStore.getState().setSaveSlpCopyDialogOpen(false));
    act(() => useSlpFormatStore.getState().openSaveSlpCopyDialog("v3"));
    expect(screen.getByRole("radio", { name: /SLP 3\.0/ }).getAttribute("aria-checked")).toBe("true");
  });

  it("the Preferences rows change what the dialogs open on", async () => {
    const st = usePreferencesStore.getState();
    await st.applySetting("files.clipExportQuality", "low");
    await st.applySetting("files.exportPackageLevel", "user");
    expect(useAppStore.getState().clipExportQuality).toBe("low");
    expect(useAppStore.getState().exportPackageLevel).toBe("user");
    // The unlabeled-points choice only matters for SLP 2.x.
    expect(getSetting("files.exportUnlabeledAs")!.hidden!()).toBe(true);
    await st.applySetting("files.exportSlpVersion", "v2");
    expect(getSetting("files.exportUnlabeledAs")!.hidden!()).toBe(false);
  });
});

describe("video path fixes", () => {
  const a = { oldPrefix: "/root/vast", newPrefix: "/Volumes/talmo" };
  const b = { oldPrefix: "", newPrefix: "D:/data" };

  it("lists the learned fixes, forgets one, and forgets all after asking", async () => {
    useAppStore.setState({ videoPrefixSwaps: [a, b] });
    render(<VideoPathFixes />);
    expect(screen.getByText("/root/vast")).toBeTruthy();
    expect(screen.getByText("(relative to the project)")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Forget /root/vast → /Volumes/talmo" }));
    expect(useAppStore.getState().videoPrefixSwaps).toEqual([b]);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Forget all…" }));
    });
    expect(confirmMessages[0]).toMatch(/Forget 1 video path fix\?/);
    expect(useAppStore.getState().videoPrefixSwaps).toEqual([]);
    expect(screen.getByText(/None yet/)).toBeTruthy();
  });

  it("is a custom row on Files & export, rendered under its description", async () => {
    expect(getSetting("files.videoPathFixes")?.control.kind).toBe("custom");
    useAppStore.setState({ videoPrefixSwaps: [a] });
    const { PreferencesWindow } = await import("@/components/preferences/PreferencesWindow");
    act(() => usePreferencesStore.getState().openPreferences({ id: "files.videoPathFixes" }));
    render(<PreferencesWindow />);
    const row = document.querySelector('[data-setting-id="files.videoPathFixes"]') as HTMLElement;
    expect(row.textContent).toContain("Video path fixes");
    expect(row.textContent).toContain("/Volumes/talmo");
  });
});

describe("show dismissed tips and prompts again", () => {
  it("uses the same storage key as the Connect queue", () => {
    expect(CONNECT_DISMISSED_FAILED_RUNS_KEY).toBe(DISMISSED_FAILED_RUNS_KEY);
  });

  it("says what comes back, then brings it back as one undo step, keeping the usage-data choice", async () => {
    useAppStore.setState({
      slpFormat3OpenAs: "view",
      legacyVideoConvert: "always",
      packagesSetupNudgeDismissed: true,
      usageDataNoticeSeen: true,
    });
    localStorage.setItem(CONNECT_DISMISSED_FAILED_RUNS_KEY, JSON.stringify(["F1", "F2"]));
    expect(dismissedItems()).toHaveLength(4);
    expect(await confirmAndShowDismissedAgain()).toBe(true);
    expect(confirmMessages[0]).toMatch(/opening SLP 3\.0 files \(now: View only\)/);
    expect(confirmMessages[0]).toMatch(/2 failed Connect runs/);
    const s = useAppStore.getState();
    expect([s.slpFormat3OpenAs, s.legacyVideoConvert, s.packagesSetupNudgeDismissed]).toEqual(["ask", "ask", false]);
    expect(s.usageDataNoticeSeen).toBe(true);
    expect(localStorage.getItem(CONNECT_DISMISSED_FAILED_RUNS_KEY)).toBeNull();
    expect(usePreferencesStore.getState().history).toHaveLength(1);
    await usePreferencesStore.getState().undo();
    expect(useAppStore.getState().slpFormat3OpenAs).toBe("view");
  });

  it("changes nothing when cancelled, or when nothing is dismissed", async () => {
    useAppStore.setState({ slpDropOnProject: "merge" });
    confirmAnswer = false;
    expect(await confirmAndShowDismissedAgain()).toBe(false);
    expect(useAppStore.getState().slpDropOnProject).toBe("merge");
    useAppStore.setState({ slpDropOnProject: "ask" });
    confirmMessages.length = 0;
    expect(await confirmAndShowDismissedAgain()).toBe(false);
    expect(confirmMessages).toEqual([]);
    expect(String(toastFn.mock.calls.at(-1)?.[0])).toMatch(/Nothing to bring back/);
  });
});

describe("export and import preferences", () => {
  it("round-trips preferences, as one undo step for the ones with a row", async () => {
    useAppStore.setState({
      markerSize: 9,
      exportSlpVersion: "v3",
      shortcutOverrides: {},
      recentProjects: [{ path: "/secret/p.slp", openedAt: 1 }] as never,
      videoPrefixSwaps: [{ oldPrefix: "/a", newPrefix: "/b" }],
      trackColorOverrides: { x: {} } as never,
    });
    useEnvironmentStore.setState({ sleapNnChannel: "stable", selectedPythonPath: "/usr/bin/python" });
    const file = transfer.buildPreferencesFile(new Date(0));
    const text = JSON.stringify(file);
    // Never recents, project data, learned paths, this computer's interpreter, or the usage-data choice.
    for (const banned of ["recentProjects", "trackColorOverrides", "videoPrefixSwaps", "selectedPythonPath", "shareUsageData", "/secret/"]) {
      expect(text.includes(banned)).toBe(false);
    }
    expect(Object.keys(file.stores)).toEqual([
      "sleap-app-preferences",
      "sleap-app-environment",
      "sleap-app-inference-skeleton-settings",
      "sleap-managed-worker",
      "sleap-ai-connector",
      "sleap-app-remote-browser",
    ]);
    expect(Object.keys(file.stores["sleap-ai-connector"])).toEqual(["enabled"]);

    // Somewhere else: defaults.
    useAppStore.setState(useAppStore.getInitialState());
    const plan = transfer.planImport(text);
    expect(plan.registry.map((r) => r.def.id).sort()).toEqual(["display.markerSize", "files.exportSlpVersion"]);
    expect(transfer.describePlan(plan)).toMatch(/Marker size \(4 px → 9 px\)/);

    expect(await transfer.importPreferences(async () => text)).toBe(true);
    expect(confirmMessages[0]).toMatch(/2 settings change/);
    expect(useAppStore.getState().markerSize).toBe(9);
    expect(useAppStore.getState().exportSlpVersion).toBe("v3");
    expect(useAppStore.getState().recentProjects).toEqual([]);
    await usePreferencesStore.getState().undo();
    expect(useAppStore.getState().markerSize).toBe(4);
    expect(useAppStore.getState().exportSlpVersion).toBe("auto");
  });

  it("imports other saved preferences through the store's own checks", async () => {
    const file = transfer.buildPreferencesFile();
    file.stores["sleap-app-preferences"].shortcutOverrides = { "not.an.action": "Ctrl+Q" };
    file.stores["sleap-app-preferences"].hiddenPanels = ["videos"];
    const plan = transfer.planImport(JSON.stringify(file));
    expect(transfer.describePlan(plan)).toMatch(/panel layout/);
    await transfer.applyImport(plan);
    expect(useAppStore.getState().hiddenPanels).toContain("videos");
    // An unknown action's shortcut is dropped, as on load.
    expect(useAppStore.getState().shortcutOverrides).toEqual({});
  });

  it("says what a change that widens access would allow, and skips values this build can't use", () => {
    const file = transfer.buildPreferencesFile();
    file.stores["sleap-managed-worker"].networkScope = "remote";
    file.stores["sleap-app-preferences"].exportPackageLevel = "everything";
    file.stores["sleap-app-preferences"].markerSize = "big";
    const plan = transfer.planImport(JSON.stringify(file));
    const text = transfer.describePlan(plan);
    expect(text).toMatch(/Who can reach this computer: Any device you pair with/);
    expect(text).toMatch(/Not imported: .*Frames to include: not one of its choices/);
    expect(text).toMatch(/Marker size: not a value this setting takes/);
  });

  it("refuses files that aren't preferences, or come from a newer SLEAP, and asks before nothing", async () => {
    expect(() => transfer.planImport("not json")).toThrow(/isn't JSON/);
    expect(() => transfer.planImport(JSON.stringify({ format: "x" }))).toThrow(/isn't a SLEAP preferences file/);
    expect(() =>
      transfer.planImport(JSON.stringify({ format: transfer.PREFERENCES_FILE_FORMAT, version: 99, stores: {} })),
    ).toThrow(/newer SLEAP/);
    const same = JSON.stringify(transfer.buildPreferencesFile());
    expect(await transfer.importPreferences(async () => same)).toBe(false);
    expect(confirmMessages).toEqual([]);
  });

  it("changes nothing when the import is cancelled", async () => {
    const file = transfer.buildPreferencesFile();
    file.stores["sleap-app-preferences"].markerSize = 8;
    confirmAnswer = false;
    expect(await transfer.importPreferences(async () => JSON.stringify(file))).toBe(false);
    expect(useAppStore.getState().markerSize).toBe(4);
  });
});
