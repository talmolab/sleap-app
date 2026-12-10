/**
 * Desktop open flows that don't go through a native dialog must ask Rust to
 * re-grant the project's fs scope (see src-tauri/src/fs_grants.rs):
 *   - autosave recovery re-grants the ORIGINAL project before probing/reading it;
 *   - the platform's open/save dialogs go through the granting Rust commands.
 * And the thin `@/lib/fsGrants` wrappers never throw.
 */
import { describe, it, expect, beforeEach, vi } from "../bun-test";

const calls: string[] = [];
type InvokeImpl = (cmd: string, args?: unknown) => Promise<unknown>;
/** Every invoke is logged to `calls`; `answer` decides the result. */
let answer: InvokeImpl = async () => null;
/** One-shot overrides of `answer`, consumed first. */
const answerOnce: InvokeImpl[] = [];
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string, args?: unknown) => {
    calls.push(`invoke:${cmd}:${JSON.stringify(args)}`);
    return (answerOnce.shift() ?? answer)(cmd, args);
  },
  Channel: class {},
  convertFileSrc: (p: string) => p,
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ label: "main" }),
}));
vi.mock("@tauri-apps/plugin-fs", () => ({
  readFile: async (p: string) => {
    calls.push(`readFile:${p}`);
    throw new Error("stop here");
  },
  writeFile: async () => {},
  exists: async () => {
    throw new Error("plugin-fs exists must not be used for load-time probes");
  },
  stat: async (p: string) => {
    calls.push(`stat:${p}`);
    return { size: 1, mtime: null };
  },
}));
vi.mock("@/lib/notify", () => ({
  toast: Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  }),
}));

beforeEach(() => {
  calls.length = 0;
  answerOnce.length = 0;
  answer = async () => null;
});

describe("restoreTauriDraft", () => {
  it("re-grants the original project before reading anything", async () => {
    // resolve_open → "new" (not already open elsewhere); regrant → true.
    answer = async (cmd: string) => {
      if (cmd === "plugin:sleap|resolve_open") return { action: "new", label: null };
      if (cmd === "plugin:sleap|regrant_trusted_project") return true;
      return null;
    };
    const { restoreTauriDraft } = await import("@/lib/draftRestoreTauri");
    const ok = await restoreTauriDraft({
      draftPath: "/appdata/sleap-drafts/sleap-draft-main-1.slp",
      projectPath: "/data/lab/proj/labels.slp",
      displayName: "labels.slp",
      savedAt: 1,
      videoCount: 0,
      videoSignatures: [],
      embedded: false,
    });
    expect(ok).toBe(false); // readFile was made to fail
    const regrantIdx = calls.findIndex((c) =>
      c.startsWith("invoke:plugin:sleap|regrant_trusted_project:"),
    );
    const readIdx = calls.findIndex((c) => c.startsWith("readFile:"));
    expect(regrantIdx).toBeGreaterThanOrEqual(0);
    expect(calls[regrantIdx]).toContain('"path":"/data/lab/proj/labels.slp"');
    expect(readIdx).toBeGreaterThan(regrantIdx);
  });

  it("does not regrant when the draft has no project path", async () => {
    const { restoreTauriDraft } = await import("@/lib/draftRestoreTauri");
    await restoreTauriDraft({
      draftPath: "/appdata/sleap-drafts/sleap-draft-main-2.slp",
      projectPath: null,
      displayName: "untitled",
      savedAt: 1,
      videoCount: 0,
      videoSignatures: [],
      embedded: false,
    });
    expect(calls.some((c) => c.includes("regrant_trusted_project"))).toBe(false);
  });
});

describe("fsGrants wrappers", () => {
  it("regrantTrustedProject returns the Rust answer and swallows errors", async () => {
    const { regrantTrustedProject } = await import("@/lib/fsGrants");
    answerOnce.push(async () => true);
    expect(await regrantTrustedProject("/data/a.slp")).toBe(true);
    answerOnce.push(async () => false);
    expect(await regrantTrustedProject("/data/b.slp")).toBe(false);
    answerOnce.push(async () => {
      throw new Error("not in tauri");
    });
    expect(await regrantTrustedProject("/data/c.slp")).toBe(false);
  });

  it("nativePathExists uses the unscoped native probe and never throws", async () => {
    const { nativePathExists } = await import("@/lib/fsGrants");
    answerOnce.push(async (cmd: string) => cmd === "plugin:sleap|path_exists");
    expect(await nativePathExists("/elsewhere/video.mp4")).toBe(true);
    answerOnce.push(async () => {
      throw new Error("boom");
    });
    expect(await nativePathExists("/elsewhere/video.mp4")).toBe(false);
  });
});

describe("forgetTrustedProjects", () => {
  it("sends the paths (or null for all) and swallows errors", async () => {
    const { forgetTrustedProjects } = await import("@/lib/fsGrants");
    await forgetTrustedProjects(["/data/a.slp"]);
    await forgetTrustedProjects();
    expect(calls).toEqual([
      'invoke:plugin:sleap|forget_trusted_projects:{"paths":["/data/a.slp"]}',
      'invoke:plugin:sleap|forget_trusted_projects:{"paths":null}',
    ]);
    answerOnce.push(async () => {
      throw new Error("not in tauri");
    });
    await forgetTrustedProjects(["/data/b.slp"]); // must not throw
  });
});

describe("platform dialogs (desktop)", () => {
  it("showOpenDialog / showSaveDialog go through the granting Rust commands", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    answer = async (cmd: string) => {
      if (cmd === "plugin:sleap|pick_open_paths") return ["/data/lab/proj/labels.slp"];
      if (cmd === "plugin:sleap|pick_save_path") return "/data/lab/proj/labels.v002.slp";
      return null;
    };
    const { getPlatform } = await import("@/platform/index");
    const platform = await getPlatform();
    expect(platform.isTauri).toBe(true);

    const picked = await platform.showOpenDialog({
      filters: [{ name: "SLEAP Labels", extensions: ["slp"] }],
    });
    expect(picked).toBe("/data/lab/proj/labels.slp");
    const saved = await platform.showSaveDialog({
      filters: [{ name: "SLEAP Labels", extensions: ["slp"] }],
      defaultName: "labels.v002.slp",
    });
    expect(saved).toBe("/data/lab/proj/labels.v002.slp");

    const open = calls.find((c) => c.startsWith("invoke:plugin:sleap|pick_open_paths:"));
    expect(open).toContain('"filters":[{"name":"SLEAP Labels","extensions":["slp"]}]');
    const save = calls.find((c) => c.startsWith("invoke:plugin:sleap|pick_save_path:"));
    expect(save).toContain('"defaultPath":"labels.v002.slp"');

    // Folder picks drop the (ignored) filters, like before.
    calls.length = 0;
    await platform.showOpenDialog({
      directory: true,
      filters: [{ name: "x", extensions: ["y"] }],
    });
    const dirCall = calls.find((c) => c.startsWith("invoke:plugin:sleap|pick_open_paths:"));
    expect(dirCall).toContain('"directory":true');
    expect(dirCall).not.toContain('"filters":[');
  });
});
