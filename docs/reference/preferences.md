<!-- Generated from src/lib/settings by scripts/gen-preferences-docs.ts. Don't edit by hand: change the registry, then run `bun scripts/gen-preferences-docs.ts`. -->

# Preferences Reference

Every setting in the Preferences window (**File ▸ Preferences…**, ++cmd+comma++ /
++ctrl+comma++), page by page, in the order the window lists them. How the
window works — saving, undo, resetting, badges — is in the
[Preferences guide](../guides/preferences.md).

- **Default** is the value a fresh install starts with.
- **Also in** is anywhere else in the app you can change the same setting;
  a change in either place shows in both.
- **Takes effect** is *Right away* unless the setting has a badge in the window.
- **Desktop only** settings appear greyed out in the browser.

## General

Window layout, text size and hints. See [View & Display](../guides/view.md#layout).

| Setting | What it does | Default | Also in | Takes effect | Desktop only |
|---|---|---|---|---|---|
| [**Text size**](../guides/view.md#layout) | Scales all text and controls in the window. | 100% | View ▸ Text Size · status bar | Right away. |  |
| [**Panels on the**](../guides/view.md#layout) | Which edge of the window the side panels sit on. | Right | View ▸ Sidebar on Left | Right away. |  |
| [**Allow several panels open at once**](../guides/view.md#layout) | When off, opening a panel closes the one that was open. | On | View ▸ Allow Multiple Panels | Right away. |  |
| [**Show hints during labeling**](../guides/labeling.md#hints) | Short tips the first time you use a labeling action. | On | Help ▸ Show Hints During Labeling | Right away. |  |

## Display

How poses, boxes and labels are drawn on every frame. Changes show on the canvas as you make them. See [View & Display](../guides/view.md).

| Setting | What it does | Default | Also in | Takes effect | Desktop only |
|---|---|---|---|---|---|
| [**Palette**](../guides/view.md#color) | Colors given to instances, tracks or nodes. | Standard | — | Right away. |  |
| [**Color predicted instances**](../guides/view.md#color) | When off, predictions are grey so they stand apart from your labels. | Off | View ▸ Color Predicted Instances | Right away. |  |
| [**Edge style**](../guides/view.md#sizing) | Wedges taper from the parent node to the child. | Line | — | Right away. |  |
| [**Bold lines**](../guides/view.md#sizing) | Draws edges twice as thick. | Off | — | Right away. |  |
| [**Marker size**](../guides/view.md#sizing) | Radius of each node marker, in screen pixels. | 4 px | — | Right away. |  |
| [**Node label size**](../guides/view.md#sizing) | Font size of node names on the frame. | 12 px | — | Right away. |  |
| [**Pose opacity**](../guides/view.md#sizing) | Lower values let the animal show through the pose. | 100% | — | Right away. |  |
| [**Crosshair when zoomed**](../guides/view.md#zoom-and-pan) | A thin crosshair at the cursor while zoomed in, for precise placement. | Off | — | Right away. |  |
| [**Show node names**](../guides/view.md#what-gets-drawn) | Node names next to each marker. | On | View ▸ Show Node Names · T | Right away. |  |
| [**Show edges**](../guides/view.md#what-gets-drawn) | Lines between connected nodes. | On | View ▸ Show Edges | Right away. |  |
| [**Show non-visible nodes**](../guides/labeling.md#visibility) | Draws nodes marked not visible as hollow markers. | On | View ▸ Show Non-Visible Nodes · Shift+V | Right away. |  |
| [**Show bounding boxes**](../guides/view.md#what-gets-drawn) | Boxes you drew or a model predicted. | On | — | Right away. |  |
| [**Show centroids**](../guides/view.md#what-gets-drawn) | Drawn or predicted centroid points. | On | — | Right away. |  |
| [**Show track scores**](../guides/tracks.md#seeing-tracks) | Adds the tracking score after each track name. | Off | — | Right away. |  |
| [**Mean node score column**](../guides/view.md#what-gets-drawn) | Adds a mean node score column to the Instances panel. | Off | — | Right away. |  |
| [**Boxes around poses**](../guides/view.md#what-gets-drawn) | Outlines each pose's points. Display only; nothing is added to the project. | Off | — | Right away. |  |
| [**Pose box padding**](../guides/view.md#what-gets-drawn) | Space around each pose box. Also where Boxes from Poses starts. | 0 px | Labels ▸ Bounding Boxes ▸ Boxes from Poses… | Right away. |  |
| [**Include predictions in pose boxes**](../guides/view.md#what-gets-drawn) | Outline predicted instances too. | Off | — | Right away. |  |
| [**Label QC display mode**](../guides/label-qc.md#the-label-qc-panel) | Which instances and points stay visible while you review. | Manual | View ▸ Display | Right away. |  |
| [**Start in pan mode**](../guides/view.md#zoom-and-pan) | Dragging the frame pans instead of selecting. P switches for the moment. | Off | View ▸ Default to Pan Mode · P | Right away. |  |

## Magnifier & trails

The inset that follows a dragged node, and the trails drawn behind each track. See [Tracks ▸ Trails](../guides/tracks.md#trails).

| Setting | What it does | Default | Also in | Takes effect | Desktop only |
|---|---|---|---|---|---|
| [**Magnifier when moving nodes**](../guides/view.md#zoom-and-pan) | A zoomed inset follows the node you drag. | On | View ▸ Magnifier When Moving Nodes | Right away. |  |
| [**Magnifier size**](../guides/view.md#zoom-and-pan) | Width of the inset, in screen pixels. | 400 px | — | Right away. |  |
| [**Magnifier zoom**](../guides/view.md#zoom-and-pan) | How much the inset enlarges. | 2× | — | Right away. |  |
| [**Play neighboring frames in the magnifier**](../guides/view.md#zoom-and-pan) | Loops nearby frames in the inset so you can judge motion. | Off | — | Right away. |  |
| [**Include earlier frames**](../guides/view.md#zoom-and-pan) | Loop frames before the current one. | On | — | Right away. |  |
| [**Include later frames**](../guides/view.md#zoom-and-pan) | Loop frames after the current one. | On | — | Right away. |  |
| [**Frames on each side**](../guides/view.md#zoom-and-pan) | How many neighboring frames to loop on each side. | 2 | — | Right away. |  |
| [**Trail length**](../guides/tracks.md#trails) | How many past frames each track's trail covers. 0 turns trails off. | Off | — | Right away. |  |
| [**Trail follows**](../guides/tracks.md#trails) | The point each trail traces. Uses the centroid when a skeleton lacks the node. | Centroid | — | Right away. |  |
| [**Fade older trail segments**](../guides/tracks.md#trails) | Older parts of each trail become more transparent. | On | — | Right away. |  |
| [**Trail opacity**](../guides/tracks.md#trails) | Opacity of the newest trail segment. | 100% | — | Right away. |  |
| [**Trail width**](../guides/tracks.md#trails) | Line width of trails. | 4 px | — | Right away. |  |

## Navigation & playback

How far the arrow keys jump, which frames they visit, and the seekbar. See [Navigation](../guides/navigation.md).

| Setting | What it does | Default | Also in | Takes effect | Desktop only |
|---|---|---|---|---|---|
| [**Medium step**](../guides/navigation.md#moving-between-frames) | Frames jumped by Ctrl+Left and Ctrl+Right (⌘ on macOS). | 10 frames | Go ▸ Frame Step Sizes… | Right away. |  |
| [**Large step**](../guides/navigation.md#moving-between-frames) | Frames jumped by Ctrl+Shift+Left and Ctrl+Shift+Right. | 100 frames | Go ▸ Frame Step Sizes… | Right away. |  |
| [**Frames to step through**](../guides/navigation.md#navigation-scope) | Which frames the arrow keys visit. | All frames | Go ▸ Navigate … · the seekbar's scope button | Right away. |  |
| [**Seekbar graph**](../guides/navigation.md#statistic-graphs) | The statistic drawn above the seekbar. | Instance Count | Tracks ▸ Seekbar Header · the seekbar's graph picker | Right away. |  |
| [**Combine values per frame by**](../guides/navigation.md#statistic-graphs) | How each instance's value becomes one value per frame. | sum | The seekbar's graph picker | Right away. |  |

## Labeling

Defaults used while you add and edit instances. See [Labeling Instances](../guides/labeling.md).

| Setting | What it does | Default | Also in | Takes effect | Desktop only |
|---|---|---|---|---|---|
| [**Propagate track changes forward**](../guides/tracks.md#propagating) | Changing an instance's track also changes it on later frames. | Off | Tracks ▸ Propagate Track Labels · Shift+P | Right away. |  |

## Keyboard shortcuts

Change, reset, import and export keyboard shortcuts. See [Keyboard Shortcuts](../reference/shortcuts.md#changing-shortcuts).

| Setting | What it does | Default | Also in | Takes effect | Desktop only |
|---|---|---|---|---|---|
| [**Keyboard shortcuts**](../reference/shortcuts.md#changing-shortcuts) | Rebind keys, reset them, or import and export SLEAP 1.x's shortcuts.yaml. Button: **Edit shortcuts…** | — | Help ▸ Keyboard Shortcuts… | — |  |

## Files & export

Export defaults, and what SLEAP keeps about your files. See [Import & Export](../guides/import-export.md).

| Setting | What it does | Default | Also in | Takes effect | Desktop only |
|---|---|---|---|---|---|
| [**Frame image format**](../guides/import-export.md#labels-packages) | How frames are stored inside .pkg.slp packages. JPEG files are smaller. | PNG | Export Labels Package, Extract Clip, Upload to SLEAP Share | Right away. |  |
| [**JPEG quality**](../guides/import-export.md#labels-packages) | Higher keeps more detail and makes larger files. | 95 | — | Right away. |  |
| [**Local scrub copies for network videos**](../guides/videos.md#playback) | A small local copy keeps scrubbing smooth over network drives. | Off | View ▸ Create Local Scrub Proxies for Network Videos | **From now on** — For videos opened from now on. | Yes |
| [**Converted video cache**](../guides/videos.md#transcoding-desktop-only) | Copies made when legacy-codec videos are converted to play. Button: **Clear…** | — | File ▸ Clear Video Transcode Cache… | — | Yes |
| [**Recent projects**](../guides/import-export.md#recent-projects-desktop) | Projects listed under File ▸ Open Recent. Button: **Clear list…** | — | File ▸ Open Recent ▸ Clear Recent Projects | — | Yes |

## Connect & sharing

How this device appears to workers, and sharing this computer. See [Remote Compute](../guides/remote-compute.md).

| Setting | What it does | Default | Also in | Takes effect | Desktop only |
|---|---|---|---|---|---|
| [**Device name**](../guides/remote-compute.md#the-connect-window) | How this device appears in a worker's list of devices. Reset leaves it alone. | — | Connect ▸ Devices with access | Right away. |  |
| [**Who can reach this computer**](../guides/remote-compute.md#sharing-this-computer-desktop-app) | Network access for this computer's worker when you share it. Asks first. | This computer only (or SSH) | Predict ▸ Connect… ▸ This Computer | **Next run** — The next time this computer starts sharing. | Yes |
| [**Keep sharing after the window closes**](../guides/remote-compute.md#sharing-this-computer-desktop-app) | The worker keeps running from the menu bar or system tray. | Off | Predict ▸ Connect… ▸ This Computer | Right away. | Yes |

## Updates & environment

Release channels and the Python environment used for training and inference. See [Installation](../installation.md#release-channels).

| Setting | What it does | Default | Also in | Takes effect | Desktop only |
|---|---|---|---|---|---|
| [**Update channel**](../installation.md#release-channels) | Which SLEAP releases are offered as updates. Help links follow it too. Reset leaves it alone. | Stable | Environment panel | **Next update check** — At the next update check. | Yes |
| [**sleap-nn channel**](../installation.md#keeping-sleap-nn-up-to-date) | Which sleap-nn releases are offered when you install or update it. | Pre-release | Environment panel | **Next update check** — At the next update check. | Yes |
| [**Python interpreter**](../installation.md#environment-setup) | The Python that runs training and inference on this computer. Reset leaves it alone. | — | Environment panel ▸ Interpreters and paths | **Next run** — From the next run. Jobs already running keep their settings. | Yes |

## Privacy & integrations

What SLEAP sends, and what may control it. See [Usage Data](../usage-data.md).

| Setting | What it does | Default | Also in | Takes effect | Desktop only |
|---|---|---|---|---|---|
| [**Share usage data**](../usage-data.md#turning-it-off) | Anonymous feature counts and errors. Never file names, paths or anything you typed. Reset leaves it alone. | On | Help ▸ Share Usage Data | Right away. |  |
| [**Allow AI apps to control SLEAP**](../installation.md#ai-apps) | Lets AI apps you allow see the open project and suggest changes you review. Asks first. | Off | Environment panel ▸ AI apps | Right away. | Yes |

## Advanced

Where your preferences are kept, and resetting them. See [Preferences](../guides/preferences.md#where-preferences-are-kept).

| Setting | What it does | Default | Also in | Takes effect | Desktop only |
|---|---|---|---|---|---|
| [**Preferences folder**](../guides/saving.md#where-preferences-live) | Opens SLEAP's .sleap-app folder in your home folder. Button: **Open folder** | — | File ▸ Open Preferences Directory… | — | Yes |
| [**Reset all preferences**](../guides/preferences.md#resetting) | Puts every preference back to its default. Lists what will change first. Button: **Reset…** | — | File ▸ Reset Preferences to Defaults… | — |  |
