# Installation

**In the browser** there is nothing to install — open
[app.sleap.ai](https://app.sleap.ai) and you have the full labeling interface.

**On the desktop** one command does it. Install that when you want native file
dialogs, direct access to files on disk, local GPU training and inference, or
offline use; [Browser vs Desktop](reference/browser-vs-desktop.md) lists the
exact differences.

**From source**, see [Development setup](#development-setup).

---

## Desktop app

=== "macOS / Linux"

    ```bash
    curl -fsSL https://app.sleap.ai/install.sh | sh
    ```

=== "Windows"

    ```powershell
    irm https://app.sleap.ai/install.ps1 | iex
    ```

That is the whole install. The script picks the right artifact for your platform
and architecture and puts the app where it belongs:

- **macOS** — the universal `.dmg`, installed to `/Applications` (or
  `~/Applications` if you can't write there)
- **Windows** — the NSIS installer
- **Linux** — the `.AppImage`, the one Linux build the app can update by itself.
  On RPM-based distributions without `dpkg` (Fedora, RHEL) it installs the
  `.rpm` instead; set `SLEAP_PREFER_DEB=1` to get the `.deb` on Debian or
  Ubuntu.

Prefer to click through a download? Every artifact is on the
[Releases page](https://github.com/talmolab/sleap-app/releases).

---

## Release channels

The app is published to several URLs at once. Which one you use decides how new
and how stable your build is. For the desktop app, the channel also decides
which updates it offers — see [Updating](#updating).

| Channel | Web | Desktop installer |
|---|---|---|
| **Stable** — full releases only | [app.sleap.ai](https://app.sleap.ai) | `app.sleap.ai/install.sh` |
| **Latest** — highest version, release *or* pre-release | [/latest/](https://app.sleap.ai/latest/) | `app.sleap.ai/latest/install.sh` |
| **Dev** — rolling, refreshed nightly | [/dev/](https://app.sleap.ai/dev/) | `app.sleap.ai/dev/install.sh` |
| **Main** — tip of `main`, rebuilt on every merge | [/main/](https://app.sleap.ai/main/) | — *web only* |
| **`<tag>`** — one release, never republished; cite this one | [/v0.1.2-2/](https://app.sleap.ai/v0.1.2-2/) | `install.sh --tag <tag>` — see below |

To install a channel other than stable, use the same command from
[Desktop app](#desktop-app) with that URL swapped in — nothing else changes:

=== "macOS / Linux"

    ```bash
    curl -fsSL https://app.sleap.ai/dev/install.sh | sh
    ```

=== "Windows"

    ```powershell
    irm https://app.sleap.ai/dev/install.ps1 | iex
    ```

To install one exact release — pre-releases included — pass its tag:

=== "macOS / Linux"

    ```bash
    curl -fsSL https://app.sleap.ai/install.sh | sh -s -- --tag v0.1.2
    ```

=== "Windows"

    ```powershell
    # `| iex` cannot pass parameters, so build a script block first.
    & ([scriptblock]::Create((irm https://app.sleap.ai/install.ps1))) -Tag v0.1.2
    ```

### Knowing what you're running

**Help ▸ About SLEAP Label** reports the exact version and whether it is a
*Stable release*, *Pre-release*, or *Dev build*. The version is also in the
window title.

Release builds are stamped by CI from the release tag, so the version a build
reports is always the version it actually is.
`/main/` builds report `<highest-tag>+main.<sha>`, which names the exact commit.

---

## Updating

Open the **Environment** panel and click **Update**. The app downloads the new
version while you keep working (its badge then reads **v… ready**), and installs
it when you quit SLEAP. To install it now, click **Restart now**; it asks first
if you have unsaved changes. An update never closes SLEAP on its own.

- **Channel** — **Preferences ▸ Updates & environment** picks which builds you
  get: *Stable*, *Latest* or *Dev*. Installed from `/latest/`? Switch it to
  **Latest**; the app starts on Stable. On **Dev** you can also
  [pick a branch](#dev-branches).
- **Auto-update** — on the same page. *Off — just tell me* (the default)
  shows a notice once per new version on your channel, with a **Download**
  button. *Install when I quit* downloads it in the background
  and installs it the next time you quit.
- **Update badge** — a pulsing orange dot on the **Environment** button means a
  newer Stable release is out (or Latest, once you've picked it). Dev builds
  don't show it.
- **Linux `.deb` / `.rpm`** — update through your package manager. Only the
  `.AppImage` updates in place.

The browser app has nothing to update — reload the page.

### Dev branches

On the **Dev** channel, SLEAP, `sleap-nn` and `sleap-connect` each follow a
branch of their GitHub repository, so you can try a change before it's released.
Set the channel to **Dev** in **Preferences ▸ Updates & environment** and a
branch row appears under it. It starts on `main`.

- **SLEAP** lists the branches that have a build: `main`, built nightly, and
  any release branches the developers have built.
- **sleap-nn** and **sleap-connect** list every branch and install its newest
  commit. The **Environment** panel shows the commit you have, and offers
  **Update** when the branch has moved on.

To go back, choose another channel, then click **Update** or **Switch** in the
**Environment** panel.

!!! warning "Branches can be out of step"

    A branch may be older than this version of SLEAP expects, or unfinished.
    Use **Stable** or **Latest** for everyday work.

---

## Environment setup

Labeling needs nothing installed. **Training and inference** need
[sleap-nn](https://nn.sleap.ai), which is Python — and the desktop app can set
that up for you.

!!! info "Desktop only"

    The **Environment** panel exists only in the desktop app, because it has to
    run processes on your machine. In the browser, use a
    [remote worker](guides/remote-compute.md) instead.

### What the Environment panel does

It manages a Python toolchain through [`uv`](https://docs.astral.sh/uv/), so you
never touch conda, pip, or a shell:

1. **Installs `uv`** if you don't have it, via the official installer.
2. **Installs `sleap-nn` and the SLEAP Connect worker (`sleap-connect`)** as isolated `uv` tools, so they cannot
   collide with anything else on your system.

You do not need to pick a Python interpreter — `uv` resolves a suitable one on its own
and downloads a managed Python if it needs to. Each piece — SLEAP itself, `uv`,
`sleap-nn` and `sleap-connect` — shows its version with a badge beside it
(**up to date**, **↑ v…** when a newer version is out, **not installed**), and an **Install** or
**Update** button appears only when there is something to do. The channels and
the interpreter are changed in Preferences: the panel's **Preferences** button
opens it.

The **Advanced** options are there if you want to override that: choose a
specific interpreter that `uv` found, or install a particular Python version for
it to use.

### GPU detection

When installing `sleap-nn`, the app has `uv` detect your GPU and pick the
matching PyTorch build (`--torch-backend=auto`) — you do not choose a CUDA
version by hand.

If you plan to [export models](guides/inference.md#exporting-a-model) to ONNX or
TensorRT, or train DETR / pretrained ViT models, use the **Extras** field in the
panel's `sleap-nn` section: tick **ONNX**, **TensorRT**, and/or **Pretrained
backbones** (`timm`, `transformers`), then click **Apply**, which reinstalls
`sleap-nn` with exactly those extras. **TensorRT** is greyed out where it can't
be used — on macOS ("Linux/Windows only") and on machines without an NVIDIA GPU.

### Keeping sleap-nn up to date

The panel reports the installed `sleap-nn` version (and its companion `sleap-io`
version), links to release notes, and offers **Update** when a newer version is
out, and **Reinstall** at any time.
Its channel, in **Preferences ▸ Updates & environment**, is **Stable** (full
releases `<0.5`), **Latest** (`>=0.4.0a4,<0.5` with `sleap-io >=0.10.0a0`, for
native SLP 3.0, `bbox_detr`, ViT backbones, and `0.4.0a2` inference options) or
**Dev** ([a branch](#dev-branches)). `uv` itself and `sleap-connect` can be
updated from the same panel; `sleap-connect` has its own channel, **Latest** or
**Dev**.

!!! tip "No GPU? No problem"

    **Train on CPU** — fine for a tiny sanity-check run, painful for anything
    real. Or pair the app with a **remote worker** that has a GPU and send
    training and inference jobs to it — this works from the browser too. See
    [Remote Compute](guides/remote-compute.md).

### AI apps

**Allow AI apps to control SLEAP**, in **Preferences ▸ Privacy & integrations**
([Preferences](guides/preferences.md)), lets AI apps on this computer —
Claude Desktop, Cursor, VS Code with GitHub Copilot, Codex, Claude Code, or any
other app that speaks MCP — work with the project you have open. It is off until
you turn it on, and exists only in the desktop app.

The Environment panel's **AI apps** section shows whether it is on, and has the
same controls as Preferences for the rest (the levels, **Connect an AI app…** and
the apps you've answered), so a change in one place shows in the other.

With it on, what an AI app you allow can do comes in levels. Turn them on and
off under **What AI apps may do** in Preferences, or in the Environment panel's
**AI apps** section:

| Level | What AI apps can do | On at first |
|---|---|---|
| **Look** | See the open project: videos, labels, predictions and [Label QC](guides/label-qc.md) flags. Always on | Yes |
| **Suggest** | Propose changes, such as fixes for Label QC flags or corrected poses. Nothing changes until you accept them | Yes |
| **Navigate** | Move your view: go to frames, select and zoom to instances, open panels, run Label QC, open a recent project | No |
| **Edit** | Change labels directly. Each change is one Undo step named after the AI app | No |
| **Run jobs** | Train, predict and save on this computer. SLEAP asks you before each one | No |

SLEAP asks before turning on **Edit** or **Run jobs**, in either place. AI apps can't delete
files or change settings.

To set an app up, turn the switch on in Preferences, click **Connect an AI app…**
(in either place) and pick the app. Each has a one-click setup (an extension, a link, a command to paste, or an
entry SLEAP adds to the app's config file after showing you the change and
backing the file up). Every app runs the same small helper SLEAP installs in
`~/.sleap/app/bin`, so the setup holds no password or token.

**Copy prompt to connect**, next to it, copies a message to paste into any AI
app instead: it gives the app that helper's command, the commands Claude Code
and Codex take, and where to read more, so the app can add SLEAP itself or tell
you where to. It also tells the app that a [remote worker](guides/remote-compute.md)'s
pairing invite comes from SLEAP's **Connect** window, so it asks you for one
rather than making one up.

The first time an app uses SLEAP, SLEAP asks whether to allow it. The name shown
is the one the app gives itself, which SLEAP can't check, so allow it only if you
just asked that app to use SLEAP. Your answer is remembered per app; **AI apps**
(in either place) lists the apps you've answered, with **Revoke** (or **Forget**) to
make an app ask again.

One SLEAP window answers AI apps at a time: the one where you turned the switch
on, or the first window at the next launch. Other windows show **Connect AI apps
to this window** to take over.

#### Labeling frames with an AI app

An AI app that can see images can propose poses for you to check, following the
approach of [Kawakita (2026)](https://arxiv.org/abs/2612.13460) and its Keypoint
Draft tool: the AI app places each keypoint with how sure it is, and you check
the unsure ones before accepting.

Open the **AI labeling** panel. Its top line says whether an AI app is connected
(**Set up** if not); below it, a dropdown picks the kind of AI labeling.
**Pose labeling**, described here, places your skeleton's keypoints
([Box labeling](#labeling-boxes-with-an-ai-app) draws bounding boxes). Two banners say what's missing before the AI app can start:

- **No skeleton yet.** **Create skeleton** opens the [Skeleton panel](guides/skeletons.md).
  Or click **Copy setup prompt**, paste it into your AI app's chat and describe
  your animal after it ("mouse, top view: snout, both ears, tail base"). The AI
  app works out a skeleton with you — keypoints, the edges between them,
  left/right pairs, and where each keypoint goes — and proposes it at the top of
  the panel to **Accept** (one Undo step) or **Reject**.
- **No frames to label.** The AI app labels the frames in the
  [Suggestions](guides/suggestions.md) list that you haven't labeled. **Generate
  20 frames** adds 20, spread evenly over your videos and away from frames already
  suggested or labeled (clicking it again fills the gaps between them); **Open Suggestions** lets
  you pick them another way.

Then:

1. **Label.** Click **Copy labeling prompt** and paste it into your AI app's chat
   (many AI apps also list it as a slash command, `/label-suggested-frames`).
   While the AI app is working, the panel says so, and its poses show up as they
   arrive. If you've labeled some frames yourself, **Use my labeled frames as
   examples** (on by default) lets the AI app look at up to 5 of them, spread
   over your videos, before it starts, to see exactly where you put each
   keypoint. Untick it to have it go by the keypoint descriptions alone. The
   choice is kept on this computer and applies to every AI app.

   Before it labels anything, the AI app shows you how it will place each
   keypoint: a table of every node with where exactly it goes, and its
   assumptions (whose left and right, which point on a part, how it tells
   similar legs apart, what it does with hidden parts). Correct anything it got
   wrong; once you agree, it proposes them as the keypoint descriptions, which you
   accept at the top of the panel, and only then starts. Once every node has a
   description and the notes cover hidden parts, it skips this check.

   !!! tip "Label a few frames yourself first"
       With no labels of yours, the panel asks you to label 3–5 frames first
       (**Go to a suggested frame** takes you to one). Examples matter less for
       where the AI app puts keypoints than for how much you can trust its
       confidence: without them, the keypoints it says it's sure of are wrong
       about as often as the ones it isn't, so reviewing the unsure ones first
       misses errors. Poses made without examples say so in the review, and
       **Accept N fully sure poses** leaves them out.
2. **Review.** The panel shows the frame on screen: each proposed animal with
   its keypoints, one row each, with a checkbox, the keypoint's name, and how sure
   the AI app is (a bar and the number, rose below the threshold, 0.7 by
   default). On the video each pose is drawn as an orange ghost with its node
   names; unsure nodes have a larger rose ring and a **?** after their name.
   Unsure keypoints start unchecked; pointing at a row rings that keypoint on the
   video (and pointing at a keypoint on the video highlights its row), and
   unchecking one fades it. To correct a keypoint, drag it on the video: it shows
   as **moved**, stays checked, and is placed where you put it.
   A keypoint the AI app can't see (under another animal or a wing, just out of
   the frame) but could estimate is **hidden**: a dashed ring on the video and a
   crossed-out eye at the end of its row. It's placed at the AI app's guess but
   marked not visible, so training leaves it out. Click the eye to make it visible
   (if you label hidden parts as visible) or to hide one it marked visible.
3. **Accept.** **Accept & next** (++a++) places each animal's checked keypoints
   (unchecked ones stay unplaced, for you to place; an animal with none checked is
   dropped) and goes to the next frame with proposals. **Reject & next** (++x++)
   drops them all. Each animal also has a checkbox beside its name: unticked, the
   whole animal is dropped (half-ticked means only some of its keypoints are kept);
   **×** drops it at once. **‹ ›** move between the frames with
   proposals. **Accept & next** is one Undo step for the frame, and ++cmd+z++ puts its poses back for review. ++a++ and ++x++ work while
   the panel is open.

Under **More**:

- **Unsure below** sets the threshold, and **Accept N fully sure poses** takes
  every pose with no unsure keypoint at once.
- **Keypoint descriptions**: a sentence for each node ("tail_base: where the fur
  ends and the tail starts") and notes on hidden or out-of-frame parts, which every
  AI app reads before placing a node. **Copy prompt** gets the AI app to draft them
  with you; its proposal shows at the top of the panel to **Accept** or **Reject**.
  They're kept for that skeleton in SLEAP's own settings on this computer (not in
  the `.slp`), and show under each node in the [Skeleton panel](guides/skeletons.md).
  **Export as Markdown…** saves them as a document; **Clear** removes them.
- Other suggestions (track fixes, deletions, frames to label) open **AI suggested
  changes**, the list of everything AI apps proposed.

#### Labeling boxes with an AI app

**Box labeling**, the third kind in the panel's dropdown, has an AI app draw
bounding boxes, each with a category from your project's list (**Labels ▸ Bounding
Boxes ▸ Box Categories**), for you to check. The AI app sees the boxes already on a frame,
with their categories and the pose each goes around, and draws them on its
pictures of the frame.

1. **Label.** Click **Copy box labeling prompt** and paste it into your AI app's
   chat (or use its slash command, `/label-boxes`). It looks at boxes you've
   drawn to see how tightly you draw them, then boxes the objects on the
   suggested frames, saying how sure it is of each box. A box around a labeled
   animal is linked to that animal's pose, as when you draw one.
2. **New categories.** If it needs a category your project doesn't have (it
   asks you first), the category shows at the top of the panel to **Accept**
   (it joins your list) or **Reject** (its boxes go too). Boxes in it wait until
   you accept it.
3. **Review.** The panel shows the frame on screen: each proposed box with a
   checkbox, its category (change it in the dropdown if it's wrong), and how sure
   the AI app is (rose below the threshold; those start unticked). On the video
   the boxes are drawn dashed in their category's color.
4. **Accept.** **Accept selected & next** (++a++) adds the ticked boxes as one
   Undo step and drops the unticked ones; **Reject all & next** (++x++) drops
   them all; **‹ ›** move between frames with boxes. ++cmd+z++ puts the boxes
   back for review.

With **Edit** on, an AI app can also add, move, recategorize and delete boxes
directly, each change one Undo step.

### Accounts

Some training and model features use accounts with outside services. Manage
them in **Preferences ▸ Accounts** ([Preferences](guides/preferences.md), ++cmd+comma++); each shows whether this
computer is signed in, and where the sign-in comes from.

| Account | Used for | Where the sign-in is kept |
|---|---|---|
| **Weights & Biases** | Logging training runs to wandb.ai, when a training config turns W&B on | The `api.wandb.ai` entry in `~/.netrc` (`_netrc` on Windows), where `wandb login` keeps it. The `WANDB_API_KEY` environment variable wins if set |
| **Hugging Face** | Downloading pretrained backbones and models that need an account | `~/.cache/huggingface/token` (or `$HF_HOME/token`), where `huggingface-cli login` keeps it. The `HF_TOKEN` environment variable wins if set |
| **SLEAP Share** | Uploading projects to slp.sh and listing your uploads ([more](guides/import-export.md#sleap-share-account)) | The app's own storage (desktop: `~/.sleap/app`) |

SLEAP doesn't keep its own copy of the Weights & Biases or Hugging Face key: it
checks the key with the service, then saves it where that tool looks, so signing
in here, or with the tool's own `login` command, works for both. **Sign out**
removes it from there. A sign-in that comes from an environment variable can only
be changed by changing the variable.

These sign-ins are for training and inference on this computer, in the desktop
app. Jobs on a [SLEAP Connect](guides/remote-compute.md) worker use the
worker's own sign-ins.

### Checking what the app sees

**Help ▸ Collect Diagnostics…** gathers the runtime, versions, detected GPU,
environment state, and recent session log into a single file you can attach to a
bug report. Look there first when training refuses to start.

---

## Development setup

To run the app from source, for example to work on it or try an unreleased
change, build it yourself. To send changes back, read
[Contributing](reference/contributing.md) next.

### Prerequisites

- [**bun**](https://bun.com) **1.3.14** (the version pinned in `.bun-version`).
  bun is the package manager and the runtime; the project has no npm/Node step.
- **git**.
- For the **desktop** build only:
    - a **Rust 1.95+** toolchain, from [rustup](https://rustup.rs). The dev-only
      `tauri-pilot` plugin uses edition 2024, so older toolchains fail.
    - the [Tauri system prerequisites](https://v2.tauri.app/start/prerequisites/)
      for your platform. On Linux, that's the packages below.

### Get the code

```bash
git clone https://github.com/talmolab/sleap-app.git
cd sleap-app
bun install
```

### Run it

=== "Browser"

    ```bash
    bun run dev          # http://localhost:5173
    ```

=== "Desktop"

    ```bash
    bun run fetch:ffmpeg # once: download the ffmpeg/ffprobe sidecars
    bun run tauri:dev
    ```

    The `ffmpeg`/`ffprobe` sidecars are not committed. Without them, Tauri fails
    with `resource path binaries/ffmpeg-<triple> doesn't exist`.

    If a browser `bun run dev` already holds port 5173, point the desktop app at
    that server instead of starting a second one:

    ```bash
    bun run tauri dev --config '{"build":{"beforeDevCommand":""}}'
    ```

### Build it

| Command | Produces |
|---|---|
| `bun run build` | Type check, then the browser build in `dist/` |
| `bun run tauri:build:local` | Desktop installers in `src-tauri/target/release/bundle/`, from a fresh clone. It fetches the ffmpeg sidecars on first run and skips the signed updater artifacts, which need a key only CI has |
| `bun run tauri:build` | What CI runs for releases |

### Linux system dependencies

```bash
sudo apt-get install libwebkit2gtk-4.1-dev libgtk-3-dev \
  libjavascriptcoregtk-4.1-dev librsvg2-dev patchelf \
  libglib2.0-dev libayatana-appindicator3-dev libdbus-1-dev \
  gstreamer1.0-plugins-base gstreamer1.0-plugins-good \
  gstreamer1.0-plugins-bad gstreamer1.0-gl \
  gstreamer1.0-alsa gstreamer1.0-pulseaudio
```

The GStreamer plugins are what the Linux WebView needs to open videos.

### Working on sleap-io.js too

The data model and SLP I/O come from
[`@talmolab/sleap-io.js`](https://iojs.sleap.ai). To develop against unpublished
changes, clone it next to this repo and link it:

```bash
git clone https://github.com/talmolab/sleap-io.js.git ../sleap-io.js
bun add file:../sleap-io.js
```

Vite detects whether `node_modules/@talmolab/sleap-io.js` is a local link or a
normal install. To go back to the published package, run
`bun add @talmolab/sleap-io.js@<version>`. CI always uses the published package,
so don't commit the `file:` link.

---

[Troubleshooting](help/troubleshooting.md)
