# Saving & Recovery

## Saving

| Action | Shortcut |
|---|---|
| Save | ++cmd+s++ / ++ctrl+s++ |
| Save As… | ++cmd+shift+s++ / ++ctrl+shift+s++ |

### File names

Save dialogs suggest a versioned name, following SLEAP's convention:

- The first save of a new project suggests `labels.v001.slp`.
- **Save As…** suggests the next version of the current name:
  `labels.v001.slp` → `labels.v002.slp`. A name with no version number gets
  one: `experiment.slp` → `experiment.v001.slp`.
- **Save** on a project that already has a file writes to that same name — it
  never bumps the version.

You can always type a different name.

### Where it writes

What **Save** does depends on where you're running:

=== "Desktop"

    **Save** writes back to the project's path on disk, like any native app.
    **Save As…** opens a native file dialog.

    **File ▸ Reveal Project in File Manager** shows the file in Finder / Explorer
    / your file manager.

=== "Browser (Chrome / Edge)"

    If you opened the file through the file picker, the page holds a writable
    handle to it and **Save** writes back to that same file in place. If you
    opened it by drag-and-drop — which yields no handle — **Save** falls back to
    a Save-As prompt. **Save As…** always prompts, and later saves go to the
    file you picked.

    The browser will ask for permission the first time it writes.

=== "Browser (Firefox / Safari)"

    These browsers can't write to a file on disk, so **Save** and **Save As…**
    both download a new copy of the `.slp` to your downloads folder. The file
    you opened is not changed.

    Because the app can't tell whether the download landed, it keeps its
    crash-recovery draft after a save here.

!!! note "Large embedded packages"

    A `.pkg.slp` with a lot of embedded image data can exceed what fits in
    memory at once. The desktop app detects this and switches to a streaming
    writer that copies image blobs disk-to-disk rather than materializing the
    whole file, so size is not a wall. It is slower over a network share, so
    saving a very large package to a mounted drive takes a while.

## Crash recovery

The app keeps a **draft** of unsaved work in the background — a debounced,
imageless snapshot written a beat after you stop editing. No toast, no dialog, no
memory cost for pixels.

- **Browser** — drafts go to the origin private file system (OPFS). Every browser
  project gets one, because browser tabs die.
- **Desktop** — drafts go to an app-local data directory.

If the app stops with unsaved work, the next launch shows a **Restore unsaved
work?** card on the welcome screen listing the recoverable drafts. Recovery is
always something you click; it never pops up on its own and never fires twice.
Starting a new project or opening another one just leaves the draft alone.

!!! warning "A draft is a net, not a save"

    On the desktop, a draft write never marks the project clean — the file on
    disk is still stale until you press ++cmd+s++. Drafts protect you from
    crashes, not from forgetting to save.

## Unsaved-work guards

The app will not let you quietly lose labels:

- Closing the window or quitting with unsaved changes prompts first
- Leaving a skeleton edit half-finished prompts first
- The [installer](../installation.md) refuses to replace a running copy of the
  desktop app

## Where preferences live

Your preferences — everything in the [Preferences window](preferences.md) — are
kept by the app, not in a file in your project or a settings file you edit:

- **Desktop:** in the desktop app's own storage on this computer, with a backup
  copy in `preferences.json` in the `.sleap/app` folder in your home folder. If
  the app's storage ever starts out empty (for example after it had to switch to
  a different local port), SLEAP restores your preferences from that copy.
- **Browser:** in the browser's storage for the site. Clearing site data for
  `app.sleap.ai` resets them.

See [Preferences ▸ Where preferences are kept](preferences.md#where-preferences-are-kept).

**Preferences ▸ Advanced ▸ Preferences folder** (desktop) opens the `.sleap/app`
folder in your home folder. Besides that backup copy, it holds what SLEAP keeps
outside the app's storage: your
[SLEAP Share](import-export.md#sleap-share-account) sign-in, the key that
identifies this computer to [paired workers](remote-compute.md), the list of
projects you've opened that lets SLEAP reopen them, and the helper [AI agents](../installation.md#ai-agents)
use to reach SLEAP.

`.sleap` in your home folder is shared by the SLEAP tools: `app` is this app's,
`connect` holds a [worker's](remote-compute.md) settings, and `models` caches
models downloaded by sleap-nn. Folders named after a version (`1.6.3`) belong to
SLEAP 1.x, which keeps using them. Versions of SLEAP before this layout kept the
app's folder in `.sleap-app`; it moves to `.sleap/app` the first time this
version starts, and `.sleap-app` is left as a link to the new place, so AI agents
set up earlier keep working. If something is holding a file in it open (on
Windows, an AI agent running the helper), SLEAP says so and the move waits for a
later start.

A `.sleap-app` that is itself a link, for example to another disk, isn't moved.
SLEAP says so and starts with a new `.sleap/app`, so workers you paired don't
recognize this computer and you're signed out of SLEAP Share. To keep using the
old settings:

1. Quit SLEAP.
2. Rename the new `.sleap/app` folder, for example to `app-new`.
3. Make `.sleap/app` a link to the place `.sleap-app` points to:

    === "Windows"

        In Command Prompt, with your own path in place of `D:\sleap-app`:

        ```bat
        mklink /J "%USERPROFILE%\.sleap\app" "D:\sleap-app"
        ```

    === "macOS and Linux"

        In a terminal, with your own path in place of `/data/sleap-app`:

        ```bash
        ln -s "/data/sleap-app" ~/.sleap/app
        ```

4. Start SLEAP again.

Set the `SLEAP_HOME` environment variable to a folder to use it in place of
`.sleap`: the app's folder is then `app` inside it. While `SLEAP_HOME` is set,
SLEAP doesn't move or use `.sleap-app`, and doesn't copy anything from `.sleap`,
so the app starts with an empty folder unless you move the old one's contents
yourself. If something that isn't a folder is in the way, SLEAP says what it is
when it starts.

Crash-recovery drafts and converted videos are not in that folder. They live in
the operating system's folders for app data and caches:

| What | Where |
|---|---|
| [Drafts](#crash-recovery) | `sleap-drafts` in the app's data folder |
| [Converted videos](videos.md#transcoding-desktop-only) and [scrub copies](videos.md#playback) | `transcodes` and `proxies` in the app's cache folder |

**File ▸ Clear Video Transcode Cache…** clears the converted videos.

**Preferences ▸ Advanced ▸ Reset all preferences** lists the preferences that differ from
their defaults, then resets them, along with the panel layout and keyboard
shortcuts. It asks first, and keeps your update channel, usage-data choice,
recent projects, video path fixes and track colors. See
[Preferences ▸ Resetting](preferences.md#resetting).
