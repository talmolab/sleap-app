/**
 * Desktop open/save dialogs go through the Rust `pick_open_paths` /
 * `pick_save_path` commands (src-tauri/src/fs_grants.rs), which grant the picked
 * file AND its project folder. The dialog plugin's own `open`/`save` grant only
 * the picked file, so nothing in the app may call them directly.
 */
import { describe, it, expect, beforeEach, vi } from "../bun-test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

type InvokeArgs = { options: Record<string, unknown> };
/** Recorded `[command, args]` calls and queued results, in order. */
const invokeCalls: [string, InvokeArgs][] = [];
const invokeResults: unknown[] = [];
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string, args: InvokeArgs) => {
    invokeCalls.push([cmd, args]);
    return invokeResults.shift() ?? null;
  },
  Channel: class {},
  convertFileSrc: (p: string) => p,
}));

const { open, save } = await import("@/lib/nativeDialog");

beforeEach(() => {
  invokeCalls.length = 0;
  invokeResults.length = 0;
});

describe("nativeDialog.open", () => {
  it("invokes the granting Rust command with the dialog options", async () => {
    invokeResults.push(["/data/lab/proj/labels.slp"]);
    const picked = await open({
      title: "Open Project",
      filters: [{ name: "SLEAP Labels", extensions: ["slp"] }],
      defaultPath: "/data/lab",
    });
    expect(picked).toBe("/data/lab/proj/labels.slp");
    expect(invokeCalls).toHaveLength(1);
    const [cmd, args] = invokeCalls[0];
    expect(cmd).toBe("plugin:sleap|pick_open_paths");
    expect(args.options).toEqual({
      title: "Open Project",
      filters: [{ name: "SLEAP Labels", extensions: ["slp"] }],
      multiple: false,
      directory: false,
      defaultPath: "/data/lab",
    });
  });

  it("returns every pick for multiple, the first for single, and null when cancelled", async () => {
    invokeResults.push(["/a/1.mp4", "/b/2.mp4"]);
    expect(await open({ multiple: true })).toEqual(["/a/1.mp4", "/b/2.mp4"]);

    invokeResults.push(["/a/models/run1"]);
    expect(await open({ directory: true })).toBe("/a/models/run1");
    const [, args] = invokeCalls[1];
    expect(args.options.directory).toBe(true);

    invokeResults.push(null);
    expect(await open()).toBeNull();
    invokeResults.push([]);
    expect(await open({ multiple: true })).toBeNull();
  });
});

describe("nativeDialog.save", () => {
  it("invokes the granting Rust save command and passes the result through", async () => {
    invokeResults.push("/data/lab/proj/labels.v001.slp");
    const path = await save({
      defaultPath: "labels.v001.slp",
      filters: [{ name: "SLEAP Labels", extensions: ["slp"] }],
    });
    expect(path).toBe("/data/lab/proj/labels.v001.slp");
    const [cmd, args] = invokeCalls[0];
    expect(cmd).toBe("plugin:sleap|pick_save_path");
    expect(args.options).toEqual({
      title: undefined,
      filters: [{ name: "SLEAP Labels", extensions: ["slp"] }],
      defaultPath: "labels.v001.slp",
    });

    invokeResults.push(null);
    expect(await save()).toBeNull();
  });
});

describe("dialog plugin is never called directly", () => {
  it("no source file imports @tauri-apps/plugin-dialog (use @/lib/nativeDialog)", () => {
    const srcRoot = join(import.meta.dir, "../../src");
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) {
          walk(p);
          continue;
        }
        if (!/\.(ts|tsx)$/.test(name)) continue;
        const rel = relative(srcRoot, p);
        // The browser stub that vite aliases the plugin to is allowed.
        if (rel.startsWith(join("lib", "stubs"))) continue;
        const text = readFileSync(p, "utf8");
        if (/(?:from\s+|import\s*\(\s*)["']@tauri-apps\/plugin-dialog["']/.test(text)) {
          offenders.push(rel);
        }
      }
    };
    walk(srcRoot);
    expect(offenders).toEqual([]);
  });
});
