/**
 * Tests for Recent Projects helpers, store persistence/actions, missing-file
 * handling in `openRecentProject`, and auto-recording on desktop open & save.
 */
import { describe, it, expect, beforeEach, vi } from "../bun-test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Labels, Skeleton, Video } from "@talmolab/sleap-io.js";

import * as realResolveVideos from "@/lib/resolveVideos";
import * as realPlatform from "@/platform/index";
import * as realNativeWrite from "@/lib/nativeWrite";
import * as realNativeRange from "@/lib/nativeRange";

let mockPickedSavePath: string | null = "/Users/alice/saved/new_project.slp";
const writtenPaths: string[] = [];
const openedViaRouting: string[] = [];
let mockExistsResult = true;
let mockOpenError: Error | null = null;

vi.mock("@/platform/index", () => ({
  ...realPlatform,
  isTauri: true,
  consumeLastBrowserFileHandle: () => null,
  getPlatform: async () => ({
    isTauri: true,
    exists: async () => mockExistsResult,
    showSaveDialog: async () => mockPickedSavePath,
    writeFile: async (path: string) => {
      writtenPaths.push(path);
    },
  }),
}));

/** Ordered log of regrant + routing calls, to check the regrant happens first. */
const openSequence: string[] = [];
let mockRegrantResult: boolean | Error = true;

vi.mock("@/lib/windowRouting", () => ({
  openOrFocusPath: async (path: string) => {
    openSequence.push(`open:${path}`);
    openedViaRouting.push(path);
    if (mockOpenError) throw mockOpenError;
  },
}));

vi.mock("@/lib/fsGrants", () => ({
  regrantTrustedProject: async (path: string) => {
    openSequence.push(`regrant:${path}`);
    if (mockRegrantResult instanceof Error) throw mockRegrantResult;
    return mockRegrantResult;
  },
  nativePathExists: async () => true,
  forgetTrustedProjects: async (paths?: string[]) => {
    forgotten.push(paths ?? "ALL");
  },
}));

/** Calls to `forgetTrustedProjects` (Rust record), `"ALL"` for a full clear. */
const forgotten: (string[] | "ALL")[] = [];

vi.mock("@/lib/notify", () => ({
  toast: Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  }),
}));

vi.mock("@/lib/resolveVideos", () => ({
  ...realResolveVideos,
  resolveExternalVideos: vi.fn(async () => {}),
}));

vi.mock("@/lib/nativeWrite", () => ({
  ...realNativeWrite,
  renameFile: vi.fn(async () => {}),
  removeFile: vi.fn(async () => {}),
}));

vi.mock("@/lib/nativeRange", () => ({
  ...realNativeRange,
  fileSize: vi.fn(async () => 1000),
  readRange: vi.fn(),
}));

vi.mock("@/stores/environmentStore", () => ({
  useEnvironmentStore: {
    getState: () => ({ checkSleapNnUpdateAndNotify: vi.fn() }),
  },
}));

import type { RecentProject } from "@/lib/recentProjects";

const {
  MAX_RECENT_PROJECTS,
  basenameOfPath,
  formatRecentProjectFolder,
  isNotFoundError,
  isRecordableRecentPath,
  openRecentProject,
  parsePersistedRecentProjects,
  recordRecentProject,
  removeRecentProject,
  sanitizeRecentProjects,
} = await import("@/lib/recentProjects");
const { loadProjectFromPath } = await import("@/lib/loadProject");
const { saveProjectAsSlp } = await import("@/lib/saveProject");
const { PERSISTED_KEYS, PREFERENCES_STORAGE_KEY, useAppStore } = await import("@/stores/appStore");
const { toast } = await import("@/lib/notify");

const FIXTURE = join(import.meta.dir, "../fixtures/minimal_instance.slp");

type Mock = { mock: { calls: unknown[][] }; mockClear: () => void };
const toastError = toast.error as unknown as Mock;

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState(useAppStore.getInitialState());
  writtenPaths.length = 0;
  openedViaRouting.length = 0;
  mockPickedSavePath = "/Users/alice/saved/new_project.slp";
  mockExistsResult = true;
  mockOpenError = null;
  toastError.mockClear();
  (toast.info as unknown as Mock).mockClear();
  (toast.success as unknown as Mock).mockClear();
});

describe("recordRecentProject / removeRecentProject", () => {
  it("trims paths, extracts basenames for POSIX and Windows, prepends newest first, and ignores blanks", () => {
    const start: RecentProject[] = [];
    const one = recordRecentProject(start, "  /Users/alice/exp1/labels.slp  ", 1000);
    expect(one).toEqual([
      { path: "/Users/alice/exp1/labels.slp", name: "labels.slp", lastOpenedAt: 1000 },
    ]);
    expect(start).toEqual([]); // immutable

    const two = recordRecentProject(one, "C:\\Users\\Alice\\exp2\\mice.pkg.slp", 2000);
    expect(two).toEqual([
      { path: "C:\\Users\\Alice\\exp2\\mice.pkg.slp", name: "mice.pkg.slp", lastOpenedAt: 2000 },
      { path: "/Users/alice/exp1/labels.slp", name: "labels.slp", lastOpenedAt: 1000 },
    ]);

    expect(recordRecentProject(two, "   ", 3000)).toEqual(two);
    expect(basenameOfPath("/a/b/c.slp")).toBe("c.slp");
    expect(basenameOfPath("C:\\a\\b\\c.slp")).toBe("c.slp");
  });

  it("deduplicates exact POSIX paths while keeping case-distinct POSIX paths separate", () => {
    let list: RecentProject[] = [];
    list = recordRecentProject(list, "/Users/alice/Exp/labels.slp", 100);
    list = recordRecentProject(list, "/Users/alice/exp/labels.slp", 200);
    expect(list).toHaveLength(2);

    list = recordRecentProject(list, "/Users/alice/Exp/labels.slp", 300);
    expect(list).toEqual([
      { path: "/Users/alice/Exp/labels.slp", name: "labels.slp", lastOpenedAt: 300 },
      { path: "/Users/alice/exp/labels.slp", name: "labels.slp", lastOpenedAt: 200 },
    ]);
  });

  it("deduplicates Windows paths case-insensitively and across slash variants", () => {
    let list: RecentProject[] = [];
    list = recordRecentProject(list, "C:\\Users\\Alice\\Data\\session.slp", 100);
    list = recordRecentProject(list, "D:\\Other\\b.slp", 200);
    list = recordRecentProject(list, "c:\\users\\alice\\data\\SESSION.SLP", 300);

    expect(list).toEqual([
      { path: "c:\\users\\alice\\data\\SESSION.SLP", name: "SESSION.SLP", lastOpenedAt: 300 },
      { path: "D:\\Other\\b.slp", name: "b.slp", lastOpenedAt: 200 },
    ]);

    list = recordRecentProject(list, "C:/Users/Alice/Data/session.slp", 400);
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ path: "C:/Users/Alice/Data/session.slp", lastOpenedAt: 400 });
  });

  it("caps the list at MAX_RECENT_PROJECTS (10)", () => {
    expect(MAX_RECENT_PROJECTS).toBe(10);
    let list: RecentProject[] = [];
    for (let i = 1; i <= 15; i++) {
      list = recordRecentProject(list, `/data/p${i}.slp`, i * 10);
    }
    expect(list).toHaveLength(MAX_RECENT_PROJECTS);
    expect(list[0].name).toBe("p15.slp");
    expect(list[9].name).toBe("p6.slp");
  });

  it("removes matching entries cleanly on POSIX and Windows without mutating input", () => {
    const initial: RecentProject[] = [
      { path: "/Users/alice/a.slp", name: "a.slp", lastOpenedAt: 10 },
      { path: "C:\\Users\\Alice\\B.slp", name: "B.slp", lastOpenedAt: 20 },
    ];
    const afterPosix = removeRecentProject(initial, "/Users/alice/a.slp");
    expect(afterPosix).toHaveLength(1);
    expect(afterPosix[0].path).toBe("C:\\Users\\Alice\\B.slp");
    expect(initial).toHaveLength(2);

    // Case mismatch on POSIX does not remove.
    expect(removeRecentProject(initial, "/Users/alice/A.slp")).toHaveLength(2);

    // Case-insensitive removal on Windows.
    const afterWin = removeRecentProject(initial, "c:\\users\\alice\\b.slp");
    expect(afterWin).toHaveLength(1);
    expect(afterWin[0].path).toBe("/Users/alice/a.slp");
  });
});

describe("formatRecentProjectFolder", () => {
  it("abbreviates macOS, Linux, and Windows home directories and handles roots cleanly", () => {
    expect(formatRecentProjectFolder("/Users/alice/projects/mice/labels.slp")).toBe("~/projects/mice");
    expect(formatRecentProjectFolder("/Users/alice/labels.slp")).toBe("~");
    expect(formatRecentProjectFolder("/home/bob/data/exp1/a.pkg.slp")).toBe("~/data/exp1");
    expect(formatRecentProjectFolder("C:\\Users\\Alice\\Documents\\lab\\labels.slp")).toBe("~\\Documents\\lab");
    expect(formatRecentProjectFolder("C:\\Users\\Alice\\labels.slp")).toBe("~");
    expect(formatRecentProjectFolder("/Volumes/NAS/lab/labels.slp")).toBe("/Volumes/NAS/lab");
    expect(formatRecentProjectFolder("/labels.slp")).toBe("/");
    expect(formatRecentProjectFolder("C:\\labels.slp")).toBe("C:\\");
    expect(formatRecentProjectFolder("labels.slp")).toBe("");
    expect(formatRecentProjectFolder("")).toBe("");
  });
});

describe("isRecordableRecentPath & sanitization", () => {
  it("accepts real desktop paths and rejects browser filenames, URLs, drafts, and temp files", () => {
    expect(isRecordableRecentPath("/Users/alice/labels.slp")).toBe(true);
    expect(isRecordableRecentPath("C:\\Users\\Alice\\labels.pkg.slp")).toBe(true);
    expect(isRecordableRecentPath("\\\\nas\\share\\labels.slp")).toBe(true);

    expect(isRecordableRecentPath("")).toBe(false);
    expect(isRecordableRecentPath("labels.slp")).toBe(false);
    expect(isRecordableRecentPath("https://slp.sh/abc/labels.slp")).toBe(false);
    expect(
      isRecordableRecentPath("/Users/alice/Library/Application Support/org.sleap.app/sleap-drafts/sleap-draft-foo-123.slp"),
    ).toBe(false);
    expect(
      isRecordableRecentPath("/Users/alice/Library/Caches/org.sleap.app/job-copies/sleap-job-training-main-1-1.slp"),
    ).toBe(false);
    expect(isRecordableRecentPath("/Users/alice/labels.slp.sleap-tmp-abc")).toBe(false);
  });

  it("sanitizes corrupt persisted payloads and parses storage payloads", () => {
    const cleaned = sanitizeRecentProjects([
      null,
      { path: "" },
      { path: "/data/a.slp", name: "", lastOpenedAt: NaN },
      { path: "/data/a.slp", name: "dup.slp", lastOpenedAt: 99 },
      { path: "/data/b.slp", name: "b.slp", lastOpenedAt: 50 },
    ]);
    expect(cleaned).toEqual([
      { path: "/data/a.slp", name: "a.slp", lastOpenedAt: 0 },
      { path: "/data/b.slp", name: "b.slp", lastOpenedAt: 50 },
    ]);

    expect(
      parsePersistedRecentProjects(
        JSON.stringify({ state: { recentProjects: [{ path: "/x/y.slp", name: "y.slp", lastOpenedAt: 7 }] } }),
      ),
    ).toEqual([{ path: "/x/y.slp", name: "y.slp", lastOpenedAt: 7 }]);
    expect(parsePersistedRecentProjects("not json")).toBeNull();
  });

  it("detects missing/not-found errors", () => {
    expect(isNotFoundError(new Error("ENOENT: no such file or directory"))).toBe(true);
    expect(isNotFoundError(new Error("The system cannot find the file specified. (os error 2)"))).toBe(true);
    expect(isNotFoundError(new Error("Permission denied"))).toBe(false);
  });
});

describe("openRecentProject", () => {
  it("re-grants the project's fs scope (Rust-recorded paths only) before opening it", async () => {
    openSequence.length = 0;
    mockExistsResult = true;
    mockRegrantResult = true;

    const ok = await openRecentProject("/data/lab/proj/labels.slp");
    expect(ok).toBe(true);
    expect(openSequence).toEqual([
      "regrant:/data/lab/proj/labels.slp",
      "open:/data/lab/proj/labels.slp",
    ]);
  });

  it("still opens when Rust refuses the regrant (e.g. an entry recorded before this version)", async () => {
    openSequence.length = 0;
    mockExistsResult = true;
    mockRegrantResult = false;
    expect(await openRecentProject("/data/lab/old/labels.slp")).toBe(true);
    expect(openSequence).toEqual(["regrant:/data/lab/old/labels.slp", "open:/data/lab/old/labels.slp"]);

    openSequence.length = 0;
    mockRegrantResult = new Error("command not found");
    expect(await openRecentProject("/data/lab/old/labels.slp")).toBe(true);
    expect(openSequence).toEqual(["regrant:/data/lab/old/labels.slp", "open:/data/lab/old/labels.slp"]);
    mockRegrantResult = true;
  });

  it("does not regrant a missing file, and keeps it trusted (drive may be unplugged)", async () => {
    openSequence.length = 0;
    forgotten.length = 0;
    useAppStore.getState().addRecentProject("/data/lab/gone/labels.slp");
    mockExistsResult = false;
    expect(await openRecentProject("/data/lab/gone/labels.slp")).toBe(false);
    expect(openSequence).toEqual([]);
    // Removed from the menu automatically, but NOT forgotten in the Rust record.
    expect(useAppStore.getState().recentProjects).toEqual([]);
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(forgotten).toEqual([]);
  });

  it("the not-found-after-open path also keeps trust; the explicit Remove toast action forgets", async () => {
    forgotten.length = 0;
    useAppStore.getState().addRecentProject("/data/lab/vanish/labels.slp");
    mockExistsResult = true;
    mockOpenError = new Error("No such file or directory (os error 2)");
    expect(await openRecentProject("/data/lab/vanish/labels.slp")).toBe(false);
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(forgotten).toEqual([]);

    useAppStore.getState().addRecentProject("/data/lab/locked/labels.slp");
    mockOpenError = new Error("Permission denied");
    expect(await openRecentProject("/data/lab/locked/labels.slp")).toBe(false);
    const call = toastError.mock.calls.at(-1) as [string, { action?: { onClick: () => void } }];
    call[1].action?.onClick();
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(forgotten).toEqual([["/data/lab/locked/labels.slp"]]);
    mockOpenError = null;
  });

  it("uses an injected regrant dep", async () => {
    const calls: string[] = [];
    const ok = await openRecentProject("/data/x/labels.slp", {
      exists: async () => true,
      openPath: async (p) => {
        calls.push(`open:${p}`);
      },
      removeRecent: () => {},
      regrant: async (p) => {
        calls.push(`regrant:${p}`);
        return true;
      },
    });
    expect(ok).toBe(true);
    expect(calls).toEqual(["regrant:/data/x/labels.slp", "open:/data/x/labels.slp"]);
  });

  it("routes existing projects through openOrFocusPath", async () => {
    useAppStore.getState().addRecentProject("/Users/alice/exp/labels.slp");
    mockExistsResult = true;

    const ok = await openRecentProject("/Users/alice/exp/labels.slp");
    expect(ok).toBe(true);
    expect(openedViaRouting).toEqual(["/Users/alice/exp/labels.slp"]);
    expect(toastError.mock.calls).toHaveLength(0);
    expect(useAppStore.getState().recentProjects).toHaveLength(1);
  });

  it("removes missing files before routing and shows a helpful toast", async () => {
    useAppStore.getState().addRecentProject("/Users/alice/exp/deleted.slp");
    mockExistsResult = false;

    const ok = await openRecentProject("/Users/alice/exp/deleted.slp");
    expect(ok).toBe(false);
    expect(openedViaRouting).toEqual([]);
    expect(useAppStore.getState().recentProjects).toEqual([]);
    expect(toastError.mock.calls).toHaveLength(1);
    const [title, opts] = toastError.mock.calls[0] as [string, { description: string }];
    expect(title).toBe("Project file not found");
    expect(opts.description).toContain("deleted.slp");
    expect(opts.description).toContain("~/exp");
  });

  it("removes stale entries when openPath throws a not-found error", async () => {
    useAppStore.getState().addRecentProject("/Users/alice/exp/vanished.slp");
    mockExistsResult = true;
    mockOpenError = new Error("No such file or directory (os error 2)");

    const ok = await openRecentProject("/Users/alice/exp/vanished.slp");
    expect(ok).toBe(false);
    expect(useAppStore.getState().recentProjects).toEqual([]);
    expect(toastError.mock.calls[0]?.[0]).toBe("Project file not found");
  });

  it("keeps the entry on generic open errors and offers a Remove toast action", async () => {
    useAppStore.getState().addRecentProject("/Users/alice/exp/locked.slp");
    mockExistsResult = true;
    mockOpenError = new Error("Permission denied");

    const ok = await openRecentProject("/Users/alice/exp/locked.slp");
    expect(ok).toBe(false);
    expect(useAppStore.getState().recentProjects).toHaveLength(1);
    expect(toastError.mock.calls).toHaveLength(1);
    const [title, opts] = toastError.mock.calls[0] as [
      string,
      { description: string; action?: { label: string; onClick: () => void } },
    ];
    expect(title).toBe("Failed to open recent project");
    expect(opts.description).toBe("Permission denied");
    expect(opts.action?.label).toBe("Remove");

    // Clicking the toast action removes the entry cleanly.
    opts.action?.onClick();
    expect(useAppStore.getState().recentProjects).toEqual([]);
  });
});

describe("appStore recentProjects actions & persistence", () => {
  it("removing or clearing Recent Projects also forgets them in the Rust trusted record", async () => {
    forgotten.length = 0;
    const s = useAppStore.getState();
    s.addRecentProject("/data/lab/a.slp");
    s.addRecentProject("/data/lab/b.slp");
    useAppStore.getState().removeRecentProject("/data/lab/a.slp");
    useAppStore.getState().clearRecentProjects();
    // The store fires these through a dynamic import; let it settle.
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(forgotten).toEqual([["/data/lab/a.slp"], "ALL"]);
  });

  it("persists recentProjects under PREFERENCES_STORAGE_KEY and supports add/remove/clear", () => {
    expect(PERSISTED_KEYS).toContain("recentProjects");

    const s = useAppStore.getState();
    s.addRecentProject("/Users/alice/first.slp");
    s.addRecentProject("/Users/alice/second.slp");
    expect(useAppStore.getState().recentProjects.map((p) => p.name)).toEqual([
      "second.slp",
      "first.slp",
    ]);

    const persisted = JSON.parse(localStorage.getItem(PREFERENCES_STORAGE_KEY) ?? "{}") as {
      state?: { recentProjects?: RecentProject[] };
    };
    expect(persisted.state?.recentProjects?.map((p) => p.path)).toEqual([
      "/Users/alice/second.slp",
      "/Users/alice/first.slp",
    ]);

    useAppStore.getState().removeRecentProject("/Users/alice/second.slp");
    expect(useAppStore.getState().recentProjects.map((p) => p.name)).toEqual(["first.slp"]);

    useAppStore.getState().clearRecentProjects();
    expect(useAppStore.getState().recentProjects).toEqual([]);
  });
});

describe("auto-recording on desktop open & save", () => {
  it("records a real desktop project path in loadProjectFromPath, and skips failures/drafts/browser Files", async () => {
    const bytes = new Uint8Array(readFileSync(FIXTURE));

    // Successful desktop open records the path.
    expect(await loadProjectFromPath("/Users/alice/exp/session.slp", async () => bytes)).toBe(true);
    expect(useAppStore.getState().recentProjects.map((p) => p.path)).toEqual([
      "/Users/alice/exp/session.slp",
    ]);

    // Failed load does NOT record.
    expect(
      await loadProjectFromPath("/Users/alice/exp/broken.slp", async () => {
        throw new Error("ENOENT");
      }),
    ).toBe(false);
    expect(useAppStore.getState().recentProjects.map((p) => p.path)).toEqual([
      "/Users/alice/exp/session.slp",
    ]);

    // Internal crash-draft path is never recorded.
    expect(
      await loadProjectFromPath(
        "/Users/alice/Library/Application Support/org.sleap.app/sleap-drafts/sleap-draft-a-1.slp",
        async () => bytes,
      ),
    ).toBe(true);
    expect(useAppStore.getState().recentProjects.map((p) => p.path)).toEqual([
      "/Users/alice/exp/session.slp",
    ]);

    // Bare non-absolute filename (e.g. browser-style name) is never recorded.
    expect(await loadProjectFromPath("browser_only.slp", async () => bytes)).toBe(true);
    expect(useAppStore.getState().recentProjects.map((p) => p.path)).toEqual([
      "/Users/alice/exp/session.slp",
    ]);
  });

  it("records saved desktop project paths on Save and Save As, and skips cancelled Save As", async () => {
    const skeleton = new Skeleton({ nodes: ["head"], name: "mouse" });
    const video = new Video({
      filename: "/data/movie.mp4",
      backendMetadata: { shape: [10, 32, 32, 1] },
      openBackend: false,
    });
    const labels = new Labels({ videos: [video], skeletons: [skeleton], labeledFrames: [] });
    useAppStore.getState().setLabels(labels, "new.slp");

    // Cancelled Save As does NOT record.
    mockPickedSavePath = null;
    await saveProjectAsSlp(labels, "new.slp", true);
    expect(useAppStore.getState().recentProjects).toEqual([]);

    // Save As records the new path.
    mockPickedSavePath = "/Users/alice/saved/new_project.slp";
    await saveProjectAsSlp(labels, "new.slp", true);
    expect(writtenPaths).toContain("/Users/alice/saved/new_project.slp");
    expect(useAppStore.getState().recentProjects.map((p) => p.path)).toEqual([
      "/Users/alice/saved/new_project.slp",
    ]);

    // In-place Save bumps the path to the front.
    useAppStore.getState().addRecentProject("/Users/alice/other/earlier.slp");
    expect(useAppStore.getState().recentProjects[0].path).toBe("/Users/alice/other/earlier.slp");
    await saveProjectAsSlp(labels, "new_project.slp", false);
    expect(useAppStore.getState().recentProjects[0].path).toBe("/Users/alice/saved/new_project.slp");
  });
});
