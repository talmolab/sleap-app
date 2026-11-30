/**
 * Native open / save dialogs for the desktop app that also grant fs scope.
 *
 * Drop-in for `@tauri-apps/plugin-dialog`'s `open` / `save` (same option names,
 * same return shapes), but the dialog is shown by the Rust `pick_open_paths` /
 * `pick_save_path` commands (src-tauri/src/fs_grants.rs), which grant what the
 * user picked on the Rust side:
 *   - a picked or saved FILE gets the file plus its folder (recursively), unless
 *     the folder is a filesystem root or the home directory — so in-place save,
 *     the atomic save's sibling `*.sleap-tmp-*` file, `models/` discovery and
 *     training/inference config reads work for projects outside the standard
 *     user folders;
 *   - a picked FOLDER gets the folder, recursively (root/home: direct children).
 * The plugin's own `open` grants only the picked file, which is why every dialog
 * in the app goes through here (a unit test guards against direct imports).
 *
 * Desktop only: callers already branch on `isTauri` / `platform.isTauri`.
 */
import { invoke } from "@tauri-apps/api/core";
import { sleapCmd } from "./sleapPlugin";

export interface DialogFilter {
  name: string;
  extensions: string[];
}

export interface OpenDialogOptions {
  title?: string;
  filters?: DialogFilter[];
  multiple?: boolean;
  directory?: boolean;
  defaultPath?: string;
}

export interface SaveDialogOptions {
  title?: string;
  filters?: DialogFilter[];
  defaultPath?: string;
}

/** Same return typing as the plugin's `open`: `string[]` when `multiple: true`. */
export type OpenDialogReturn<T extends OpenDialogOptions> = T["multiple"] extends true
  ? string[] | null
  : string | null;

/** Native open dialog. `multiple` → `string[] | null`, otherwise `string | null`. */
export async function open<T extends OpenDialogOptions>(
  options?: T
): Promise<OpenDialogReturn<T>> {
  const opts: OpenDialogOptions = options ?? {};
  const picked = await invoke<string[] | null>(sleapCmd("pick_open_paths"), {
    options: {
      title: opts.title,
      filters: opts.filters,
      multiple: opts.multiple ?? false,
      directory: opts.directory ?? false,
      defaultPath: opts.defaultPath,
    },
  });
  const result: string | string[] | null =
    !picked || picked.length === 0 ? null : opts.multiple ? picked : picked[0];
  return result as OpenDialogReturn<T>;
}

/** Native save dialog. Returns the chosen path, or `null` if cancelled. */
export async function save(options: SaveDialogOptions = {}): Promise<string | null> {
  return (
    (await invoke<string | null>(sleapCmd("pick_save_path"), {
      options: {
        title: options.title,
        filters: options.filters,
        defaultPath: options.defaultPath,
      },
    })) ?? null
  );
}
