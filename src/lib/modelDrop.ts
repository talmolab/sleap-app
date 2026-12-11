/**
 * What a drop on the Inference panel's Models box adds.
 *
 * A model is a run directory (what `--model_paths` expects). A dropped folder
 * is added as is; a dropped file (best.ckpt, training_config.yaml,
 * model.onnx, …) adds the folder it is in.
 */

/** The folder holding `path` (either separator; a root keeps its slash). */
export function parentDir(path: string): string {
  const trimmed = path.replace(/[/\\]+$/, "");
  const i = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (i < 0) return trimmed;
  if (i === 0) return trimmed[0];
  // `C:\model.ckpt` → `C:\`
  if (i === 2 && /^[A-Za-z]:/.test(trimmed)) return trimmed.slice(0, 3);
  return trimmed.slice(0, i);
}

/**
 * Model directories for dropped paths, in drop order, without repeats.
 * `isDirectory` says whether a path is a folder; when it can't tell (throws),
 * the path is taken as a folder, as the folder picker would give.
 */
export async function modelDirsFromPaths(
  paths: string[],
  isDirectory: (path: string) => Promise<boolean>,
): Promise<string[]> {
  const out: string[] = [];
  for (const raw of paths) {
    const path = raw.replace(/[/\\]+$/, "") || raw;
    let dir = path;
    try {
      if (!(await isDirectory(path))) dir = parentDir(path);
    } catch {
      /* can't tell: keep it as a folder */
    }
    if (!out.includes(dir)) out.push(dir);
  }
  return out;
}

/**
 * A path dropped as text (a worker path copied from a terminal or file
 * browser), or null when the text isn't one absolute path.
 */
export function pathFromDroppedText(text: string): string | null {
  const t = text.trim();
  if (!t || /[\r\n]/.test(t)) return null;
  const unquoted = t.replace(/^(['"])(.*)\1$/, "$2");
  if (/^file:\/\//i.test(unquoted)) {
    try {
      return decodeURIComponent(new URL(unquoted).pathname) || null;
    } catch {
      return null;
    }
  }
  return /^(\/|~\/|[A-Za-z]:[\\/]|\\\\)/.test(unquoted) ? unquoted : null;
}

/** Add `paths` to `prev`, skipping any already there. */
export function addUniquePaths(prev: string[], paths: string[]): string[] {
  const next = [...prev];
  for (const p of paths) if (!next.includes(p)) next.push(p);
  return next;
}
