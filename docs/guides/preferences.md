# Preferences

The **Preferences** window holds every lasting, app-wide setting: how poses are
drawn, how far the arrow keys jump, export defaults, release channels, what SLEAP
may share. Things that belong to a project — its skeleton, tracks, suggestions —
stay in the project and its panels.

For every setting, its default and where else it lives, see the
[Preferences reference](../reference/preferences.md).

## Opening the window

| Action | How |
|---|---|
| Open it | **File ▸ Preferences…**, ++cmd+comma++ / ++ctrl+comma++, or the gear at the right end of the status bar |
| Close it | ++esc++, ++cmd+comma++ / ++ctrl+comma++ again, or **Close** |
| Search | ++cmd+f++ / ++ctrl+f++ while the window has focus |

The window floats over the workspace instead of blocking it. Drag it by its
title bar to see the frame underneath: display changes show on the canvas as you
make them. It reopens on the page you used last.

While the window has focus, key presses stay in it, so typing a number or
pressing an arrow key never acts on your project.

The pages are listed down the left. A number next to a page counts its settings
that differ from their defaults. Each page starts with a line about what it
covers and a link to the guide for that part of the app.

## How saving works

There is no OK, Cancel or Apply. Each change applies at once and is saved at
once. SLEAP then reads the saved copy back and checks it matches, so what the
window tells you is what was actually stored, not what it tried to do.

| You see | It means |
|---|---|
| **✓ Saved** next to a setting | The change is in effect and saved |
| Green dot, **All changes saved on this computer · just now** in the footer | Everything you changed is saved. In the browser it says *in this browser* |
| **Changes apply and save … as you make them** in the footer | You haven't changed anything since SLEAP started |
| **Applied, not saved** next to a setting, and an amber footer: **Applied, but couldn't save. These changes will be lost when SLEAP closes.** | The change is in effect now, but SLEAP couldn't store it. The footer says why — usually private browsing, or browser storage that is full or blocked. **Try again** checks again once you've fixed that |
| **Not saved.** under a typed value | The value isn't valid; the reason is shown, and the previous value stays in use |

Typed values, such as frame counts and names, are saved when you press ++enter++
or leave the field; ++esc++ puts the saved value back. A slider saves when you let
go of it.

Many settings can also be changed from a menu or a panel — the setting's
details show where. It is the same setting in both places: change it in one and
the other follows.

## Undo

Each change shows a note at the bottom of the window, such as *Marker size: 4 px →
7 px*, with an **Undo** button. ++cmd+z++ / ++ctrl+z++ while the window has
focus (and you're not typing in a field) does the same, and steps back through
earlier changes one at a time.

This undo is separate from the project's: undoing a preference never touches
your labels, and **Labels ▸ Undo** never changes a preference.

## Changed settings

- A **green bar** at the left of a setting marks one that differs from its
  default.
- **↺** next to it puts that one setting back. Hover over it to see the
  default.
- **Show changed only**, in the footer, hides every setting that is at its
  default, on every page and in search results. Use it to see at a glance what
  you've customized.

## Resetting

**Restore page defaults**, in the footer, resets every changed setting on the
page you're on. The first click names them — *Reset Marker size, Palette and
Edge width?* — and a second click does it. The whole reset is one **Undo**.

**Reset all preferences**, on the **Advanced** page, resets everything. Before changing anything it lists the
preferences that will go back to their defaults, along with anything else it
resets, such as the panel layout, and what it
keeps: your projects, recent projects, video path fixes, track colors, update
channel and usage-data choice.

A few settings are never reset, because resetting them would surprise you or
undo a deliberate choice. The [reference](../reference/preferences.md) marks them
*Reset leaves it alone*.

## When changes take effect

Most changes take effect immediately. A badge on a setting marks the ones that
wait:

| Badge | Takes effect |
|---|---|
| **Next run** | From the next training or inference run, or the next time sharing starts. Jobs already running keep their settings |
| **Next update check** | The next time SLEAP checks for updates |
| **From now on** | For what you open or create from now on. Work already open keeps its settings |
| **After restart** | When SLEAP restarts |

Right after you change one of these, the setting says when the change will take
effect.

Changing an **After restart** setting shows a banner at the top of the window
listing what waits, with **Restart now** and **Later**. After **Later**, the
footer keeps a count of the changes waiting. Changing a setting back to its
value at launch takes it off the list.

### Settings that ask first

Settings marked **Asks first** let other devices or apps reach your computer or
your project — for example who can reach this computer when you share it, or
allowing AI agents to control SLEAP. Changing one to give more access shows what
that allows, in plain words, with a button to confirm and **Cancel**. Nothing
changes until you confirm. Changing it back to give less access needs no
confirmation.

## Details

**⌄** at the right of a setting opens its details:

- **Default** — the value a fresh install starts with.
- **Also in** — other places in the app to change it, with the menu path and
  keyboard shortcut.
- **Takes effect** — right away, or when (see the badges above).
- **Saved** — where it is kept (see [below](#where-preferences-are-kept)).
- **Learn more** — opens the section of these docs that covers it, on the docs
  version that matches your app, as **Help ▸ Documentation** does.

## Searching

The search box at the top searches every page at once. It matches setting
names and descriptions, menu paths (*View ▸ Show Edges*), the names of a
setting's choices, and other names people know a setting by: *frame step sizes*
finds the arrow-key steps, *telemetry* finds **Share usage data**. Every word you
type has to match. Results are grouped by page; click a
page's name to go to it. ++esc++ clears the search.

## Desktop-only settings in the browser

Some settings only work in the desktop app — sharing this computer, release
channels, the Python environment, AI agents. In the browser they are still listed,
so you can find them and know they exist, but greyed out at the bottom of their
page under **Desktop app only**. **why?** links to
[Browser vs Desktop](../reference/browser-vs-desktop.md).

## Where preferences are kept

Preferences belong to the computer or browser you use SLEAP in. They are not
saved in your project, so a `.slp` you send someone doesn't carry them.

=== "Desktop"

    Saved by the desktop app on this computer, for your user account, with a
    copy in `preferences.json` in the folder **Advanced ▸ Preferences folder**
    opens (normally `~/.sleap/app`). All SLEAP windows use the same
    preferences: a change in one window shows in the others.

    Each time you start SLEAP, the first change also keeps that file as it was
    in `preferences.json.bak`. If the file is ever damaged, SLEAP uses the
    `.bak` copy, keeps the damaged one as `preferences-unreadable-1.json`, and
    tells you.

=== "Browser"

    Saved in this browser's storage for the site, separately for each browser
    and browser profile. Every version of the app on `app.sleap.ai` (stable,
    `/latest/`, `/dev/`) uses the same preferences.

    **Clearing site data** for `app.sleap.ai` resets them, and a private window
    forgets them when it closes.

Sign-ins on the **Accounts** page aren't preferences: Weights & Biases and
Hugging Face keys stay in each tool's own credential store, and SLEAP keeps no
copy (see [Installation ▸ Accounts](../installation.md#accounts)). Exporting your
preferences never includes them.

### Moving preferences to another computer

**Export preferences**, on the **Advanced** page, saves your preferences to a
file. **Import preferences** loads one: it lists what will change, and what it
can't use, and asks first. Settings the file doesn't mention stay as they are.

The file leaves out what belongs to one computer, so it's safe to share:

- sign-ins, recent files and anything about your projects
- folders and file locations, such as the Python interpreter, shared folders,
  video path fixes and folders pinned in the remote folder browser
- hardware choices: the device and runtime for inference, and the accelerator,
  GPUs and data loading for training
- who can reach the computer, whether AI agents may control SLEAP, and whether to
  share usage data

The **Saved** line in a setting's details says where that setting is kept. A
few things SLEAP remembers are kept apart from preferences — on the desktop, in
the folder **Advanced ▸ Preferences folder** opens. See
[Saving & Recovery ▸ Where preferences live](saving.md#where-preferences-live).
