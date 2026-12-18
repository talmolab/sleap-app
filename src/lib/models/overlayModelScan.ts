/**
 * Discover trained sleap-nn models on disk for the overlay picker (#283).
 *
 * On open, the "Set Overlay Models" dialog scans the folder next to the loaded
 * project (and its `models/` subfolder) for model dirs sleap-nn can run, with
 * the same reader as the Inference panel (`readModelDir`). The Browse… escape
 * hatch classifies a single user-picked dir the same way.
 *
 * Filesystem access is injectable ({@link ScanFs}) so the assembly logic is
 * unit-testable without the Tauri runtime; the default reader lazily imports
 * `@tauri-apps/plugin-fs` (desktop-only — the overlay is desktop-only anyway).
 */

import { readModelDir, scanModels, type ModelFsAccess } from "@/lib/modelDiscovery";
import type { ModelCatalogEntry } from "@/lib/models/overlayModelSelectionCore";

/** Minimal filesystem surface the scan needs (injectable for tests). */
export interface ScanFs {
  readDir(path: string): Promise<{ name: string; isDirectory: boolean }[]>;
  readTextFile(path: string): Promise<string>;
  exists(path: string): Promise<boolean>;
}

/** Result of classifying one directory (used by Browse…). `head` is null when the
 *  dir has no readable `training_config.yaml`; `trained` is whether `best.ckpt` exists. */
export interface ClassifiedModelDir {
  path: string;
  runName: string;
  head: string | null;
  trained: boolean;
}


/** The separator this path uses (Windows backslash only when there's no forward slash). */
function sep(p: string): "\\" | "/" {
  return p.includes("\\") && !p.includes("/") ? "\\" : "/";
}

/** Join `name` onto `dir` using `dir`'s own separator. */
export function joinPath(dir: string, name: string): string {
  const s = sep(dir);
  return dir.endsWith(s) ? dir + name : dir + s + name;
}

/** The parent directory of `p` (both separators). */
export function dirName(p: string): string {
  const s = sep(p);
  const i = p.lastIndexOf(s);
  return i <= 0 ? p : p.slice(0, i);
}

/** The last path segment of `p` (both separators). */
export function baseName(p: string): string {
  const s = sep(p);
  const i = p.lastIndexOf(s);
  return i < 0 ? p : p.slice(i + 1);
}

/** Where to look for models: the project's folder and its `models/` subfolder. */
export function overlayScanRoots(projectPath: string | null): string[] {
  if (!projectPath) return [];
  const dir = dirName(projectPath);
  return [dir, joinPath(dir, "models")];
}

/** Default {@link ScanFs} backed by the Tauri fs plugin (desktop-only at runtime). */
async function defaultFs(): Promise<ScanFs> {
  const { readDir, readTextFile, exists } = await import("@tauri-apps/plugin-fs");
  return {
    async readDir(path) {
      const entries = await readDir(path);
      return entries.map((e) => ({ name: e.name, isDirectory: e.isDirectory }));
    },
    readTextFile: (path) => readTextFile(path),
    exists: (path) => exists(path),
  };
}

/** The model scanner's filesystem, from a {@link ScanFs} (which has no mtimes). */
function modelFs(io: ScanFs): ModelFsAccess {
  return { ...io, mtimeMs: async () => 0 };
}

/**
 * Classify one directory as a (possibly untrained / non-model) model dir.
 * `trained` is whether sleap-nn can run it (`best.ckpt`, safetensors, an export).
 */
export async function classifyModelDir(path: string, fs?: ScanFs): Promise<ClassifiedModelDir> {
  const io = fs ?? (await defaultFs());
  const m = await readModelDir(path, modelFs(io));
  return { path, runName: baseName(path), head: m?.headKey ?? null, trained: m?.runnable ?? false };
}

/**
 * Scan `roots` for model dirs the overlay can run, one {@link ModelCatalogEntry}
 * each (the Inference panel's scanner, lib/modelDiscovery.ts). Deduped by
 * path; roots that can't be listed are skipped.
 */
export async function scanModelCatalog(
  roots: string[],
  fs?: ScanFs,
): Promise<ModelCatalogEntry[]> {
  const io = fs ?? (await defaultFs());
  return (await scanModels(roots, modelFs(io)))
    .filter((m) => m.kind === "trained" && m.runnable)
    .map((m) => ({ path: m.path, runName: baseName(m.path), head: m.headKey }));
}
