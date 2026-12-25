# New in SLEAP App

Coming from the Qt GUI (SLEAP v1.5–1.6)? Your projects, skeletons, models and
keyboard habits carry over: SLEAP App opens the same `.slp` files and keeps the
same menus and shortcuts. This page lists what it adds that the Qt GUI doesn't
have.

## Labeling

- **[Undo and redo](guides/labeling.md#undo)** for every edit — node drags,
  deleted instances, track changes, skeleton edits, merges. The Qt GUI has no
  undo.
- **[Magnifier When Moving Nodes](guides/view.md#zoom-and-pan)**, with
  **Play Neighboring Frames in Magnifier** to loop the frames around the
  current one inside it.
- **[Pose Opacity](guides/view.md#sizing)** — fade the pose to 75%, 50% or 25%
  to see the animal underneath.
- **[Labeling hints](guides/labeling.md#hints)** — tips on screen for common
  first-time mistakes, as you make them.
- **[Per-track colors](guides/tracks.md#renaming-and-recoloring)** — pick the
  color of any track yourself.
- **[Frames done for one target](guides/labeling.md#frames-done-for-one-target)**
  — in a project with several skeletons or box categories, mark a frame
  complete for one of them; its models train only on frames done for it.

## Finding mistakes

SLEAP v1.5 added an anomaly score. [Label Quality Check](guides/label-qc.md)
goes further:

- **[Structural and geometric checks](guides/label-qc.md#what-it-checks)** —
  duplicate instances, drawn bounding boxes, left/right swaps, chains labeled
  out of order, one animal split into two instances.
- **[GMM score](guides/label-qc.md#the-gmm-score)** next to the anomaly score.
- **[Flags on the video](guides/label-qc.md#the-label-qc-panel)** and a side
  panel to step through them frame by frame.
- **[Review window](guides/label-qc.md#the-review-window)** — fix flagged
  instances one after another without leaving the list.
- **[Ignore a flag](guides/label-qc.md#ignoring-a-flag)** you've checked, so it
  stops coming back.

## Training and inference

- **[Train on another computer](guides/remote-compute.md)** — pair a GPU
  workstation or cluster node, browse its files, queue jobs, and pull results
  back. The Qt GUI could only export a training package to run by hand.
- **[Dry run](guides/training.md#checking-before-you-train-desktop)** — check
  a configuration in seconds before committing to a long run.
- **Auto [crop size](guides/training.md#key-ideas) and
  [max stride](guides/training.md#full-configuration)** from your labeled
  animals, with [GPU and cache memory estimates](guides/training.md#in-the-panel)
  before you start.
- **[ONNX and TensorRT](guides/inference.md#exporting-a-model)** — export a
  trained model for faster inference, and run it from the Inference panel.
- **[Box detectors and multi-skeleton inference](guides/inference.md#models)** —
  train and run **Box Detector** (CenterNet, SSD, DETR) and **Top-Down (Box
  Crops)** pipelines locally or remotely, and run matched models per skeleton
  with per-skeleton inference and tracking settings (including **Kalman Tracked
  Nodes**) in multi-skeleton projects.

## Videos and saving

- **[Autosave and crash recovery](guides/saving.md#crash-recovery)** — unsaved
  work is drafted in the background and offered back after a crash.
- **[Check Frames](guides/videos.md#checking-a-videos-frames)** — find frames
  that won't decode or seek to the wrong place, and re-encode the video.
- **[Scrub proxies](reference/browser-vs-desktop.md)** (desktop) — smooth
  scrubbing through videos stored on a network drive.
- **[Open a video on its own](guides/videos.md#opening-a-video-on-its-own)** —
  **File ▸ Open Video…** or a drop on the Welcome screen goes straight to the
  viewer, no project needed.
- **[TIFF stacks and image sequences](guides/videos.md#tiff-stacks)** — open
  multi-page, 16-bit and float TIFFs (ImageJ/OME hyperstacks too), or a set or
  folder of images as one video.
- **[Intensity in real units](guides/view.md#intensity)** — the View panel's
  histogram and min/max work on a 16-bit or float video's own values, with
  **Auto**, **Gamma** and **Invert**, and stay smooth while you pan and zoom.
- **[Playback at the video's own frame rate](reference/preferences.md#navigation-playback)** — Play
  runs at the rate the video was recorded at, up to 60 fps. Earlier versions of
  SLEAP App always played at 30 fps; **Preferences ▸ Navigation & playback ▸ Frame rate**
  brings that back.
- **[One settings folder](guides/saving.md#where-preferences-live)** (desktop) — the app
  now keeps its files in `.sleap/app` in your home folder, next to the other
  SLEAP tools' folders. What earlier versions kept in `.sleap-app` moves there by
  itself the first time you start this version.

## Working with AI agents

- **[Connect an AI agent](installation.md#ai-agents)** (desktop) — let Claude, Cursor,
  VS Code, Codex or any other app that speaks MCP look at the project you have
  open and suggest fixes for you to accept. Off until you turn it on; you choose
  how much it may do, and SLEAP asks the first time each app connects.

## Getting started

- **[Runs in the browser](reference/browser-vs-desktop.md)** — at
  [app.sleap.ai](https://app.sleap.ai), with no install. The
  [desktop app](installation.md) adds local training and offline use.
- **[Interactive tutorial](tutorial/index.md)** — **Start Tutorial** walks you
  through labeling, training and proofreading on a sample video.
- **[One-click sample video](tutorial/new-project.md)** — **Use sample
  video** in New Project, to try things out without your own data.
- **[Search Menus](reference/menus.md#help)** — **Help ▸ Search Menus…** finds
  any command by name.
- **[Preferences window](guides/preferences.md)** — every app-wide setting in
  one window you can search and keep open beside your work. Changes apply and
  save as you make them, with **Undo**, a mark on anything you've changed, and
  reset for one setting or a whole page. Settings link to their section of these
  docs, and the [full list](reference/preferences.md) is in the reference.
