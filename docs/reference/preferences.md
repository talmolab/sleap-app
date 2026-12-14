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
| [**Panels on the**](../guides/view.md#layout) | Which edge of the window the side panels sit on. | Right | — | Right away. |  |
| [**Allow several panels open at once**](../guides/view.md#layout) | When off, opening a panel closes the one that was open. | On | — | Right away. |  |
| [**Show hints during labeling**](../guides/labeling.md#hints) | Short tips the first time you use a labeling action. | On | — | Right away. |  |
| [**Show dismissed tips and prompts again**](../guides/saving.md#where-preferences-live) | Brings back reminders you closed and questions you answered with Always do this. Button: **Show again…** | — | — | — |  |

## Display

How poses, boxes and labels are drawn on every frame. Changes show on the canvas as you make them. See [View & Display](../guides/view.md).

| Setting | What it does | Default | Also in | Takes effect | Desktop only |
|---|---|---|---|---|---|
| [**Palette**](../guides/view.md#color) | Colors given to instances, tracks or nodes. | Standard | — | Right away. |  |
| [**Color by**](../guides/view.md#color) | What each palette color marks: instances, tracks, nodes or edges. | Auto (Node / Track) | View panel ▸ Color by | Right away. |  |
| [**Color predicted instances**](../guides/view.md#color) | When off, predictions are grey so they stand apart from your labels. | Off | View ▸ Color Predicted Instances | Right away. |  |
| [**Edge style**](../guides/view.md#sizing) | Wedges taper from the parent node to the child. | Line | — | Right away. |  |
| [**Marker size**](../guides/view.md#sizing) | Radius of each node marker on your labels, in screen pixels. | 4 px | — | Right away. |  |
| [**Marker outline**](../guides/view.md#sizing) | Width of the ring around each marker on your labels. 0 draws none. | 1 px | — | Right away. |  |
| [**Marker outline color**](../guides/view.md#sizing) | The instance's own color, or white or black to stand out. | Match instance color | — | Right away. |  |
| [**Marker fill**](../guides/view.md#sizing) | How solid the inside of each marker is. 0% leaves only the outline. | 50% | — | Right away. |  |
| [**Edge width**](../guides/view.md#sizing) | Width of the lines between your labels' nodes, in screen pixels. | 2 px | — | Right away. |  |
| [**Edge opacity**](../guides/view.md#sizing) | How solid the lines between your labels' nodes are. | 80% | — | Right away. |  |
| [**Node label size**](../guides/view.md#sizing) | Font size of node names on the frame. | 12 px | — | Right away. |  |
| [**Pose opacity**](../guides/view.md#sizing) | Lower values let the animal show through the pose. | 100% | — | Right away. |  |
| [**Mask opacity**](../guides/view.md#sizing) | Fill of segmentation masks; their outlines follow pose opacity. | 35% | — | Right away. |  |
| [**Crosshair when zoomed**](../guides/view.md#zoom-and-pan) | A thin crosshair at the cursor while zoomed in, for precise placement. | Off | — | Right away. |  |
| [**Prediction marker size**](../guides/view.md#predictions) | Radius of each node marker on predicted instances, in screen pixels. | 3 px | — | Right away. |  |
| [**Prediction marker outline**](../guides/view.md#predictions) | Width of the ring around each predicted marker. 0 draws none. | 1 px | — | Right away. |  |
| [**Prediction outline color**](../guides/view.md#predictions) | The marker's own color, or white or black to stand out. | Black | — | Right away. |  |
| [**Prediction marker fill**](../guides/view.md#predictions) | How solid the inside of each predicted marker is. | 90% | — | Right away. |  |
| [**Prediction edge width**](../guides/view.md#predictions) | Width of the lines between predicted nodes, in screen pixels. | 1 px | — | Right away. |  |
| [**Prediction edge opacity**](../guides/view.md#predictions) | How solid the lines between predicted nodes are. 0% hides them. | 50% | — | Right away. |  |
| [**Dashed prediction edges**](../guides/view.md#predictions) | Draws predicted edges as dashed lines (Line edge style only). | Off | — | Right away. |  |
| [**Show node names**](../guides/view.md#what-gets-drawn) | Node names next to each marker. | On | View ▸ Show Node Names · T | Right away. |  |
| [**Show edges**](../guides/view.md#what-gets-drawn) | Lines between connected nodes. | On | View ▸ Show Edges | Right away. |  |
| [**Show non-visible nodes**](../guides/labeling.md#visibility) | Draws nodes marked not visible as hollow markers. | On | View ▸ Show Non-Visible Nodes · Shift+V | Right away. |  |
| [**Show non-visible nodes for**](../guides/labeling.md#visibility) | Whose are drawn: every instance's, or only the selected one's (the first until you select one). | All instances | View ▸ Show Non-Visible Nodes For | Right away. |  |
| [**Show bounding boxes**](../guides/view.md#what-gets-drawn) | Boxes you drew or a model predicted. | On | — | Right away. |  |
| [**Show centroids**](../guides/view.md#what-gets-drawn) | Drawn or predicted centroid points. | On | — | Right away. |  |
| [**Show track names**](../guides/tracks.md#seeing-tracks) | The "Track: name" label above each tracked instance. | On | View ▸ Show Track Names · Shift+T | Right away. |  |
| [**Show masks**](../guides/view.md#what-gets-drawn) | Drawn or predicted segmentation masks. | On | — | Right away. |  |
| [**Show ROIs**](../guides/view.md#what-gets-drawn) | Regions of interest: polygons and polylines, on a frame or the whole video. | On | — | Right away. |  |
| [**Polygons make masks**](../guides/view.md#what-gets-drawn) | The polygon tool (L) makes each closed polygon a new mask, not a vector ROI. | Off | Labels ▸ ROIs and Masks ▸ Polygons Make Masks | Right away. |  |
| [**Brush size**](../guides/view.md#what-gets-drawn) | Diameter of the mask brush (D) and eraser (E). Comma and period change it while painting. | 16 px | — | Right away. |  |
| [**Brush shape**](../guides/view.md#what-gets-drawn) | Tip of the mask brush and eraser: round, or square for straight edges. | Round | Labels ▸ ROIs and Masks ▸ Square Brush | Right away. |  |
| [**Show track scores**](../guides/tracks.md#seeing-tracks) | Adds the tracking score after each track name. | Off | — | Right away. |  |
| [**Mean node score column**](../guides/view.md#what-gets-drawn) | Adds a mean node score column to the Instances panel. | Off | — | Right away. |  |
| [**Boxes around poses**](../guides/view.md#what-gets-drawn) | Outlines each pose's points. Display only; nothing is added to the project. | Off | — | Right away. |  |
| [**Pose box padding**](../guides/view.md#what-gets-drawn) | Space around each pose box. Also where Boxes from Poses starts. | 0 px | Labels ▸ Bounding Boxes ▸ Boxes from Poses… | Right away. |  |
| [**Include predictions in pose boxes**](../guides/view.md#what-gets-drawn) | Outline predicted instances too. | Off | — | Right away. |  |
| [**Show only the selected instance**](../guides/labeling.md#visibility) | Hides the other instances on the frame. Shows the first one until you select one. | Off | View ▸ Show Only Selected Instance | Right away. |  |
| [**Start in pan mode**](../guides/view.md#zoom-and-pan) | Dragging the frame moves the view; clicks still select. Off: dragging draws a selection box. P switches. | On | View ▸ Default to Pan Mode · P | Right away. |  |
| [**Scroll wheel**](../guides/view.md#zoom-and-pan) | Zoom: scrolling zooms at the pointer; Shift + scroll pans. Pan: scrolling pans; Ctrl + scroll zooms. | Zoom | — | Right away. |  |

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

How far the arrow keys jump, which frames they visit, the seekbar, and how much video is kept in memory. See [Navigation](../guides/navigation.md).

| Setting | What it does | Default | Also in | Takes effect | Desktop only |
|---|---|---|---|---|---|
| [**Medium step**](../guides/navigation.md#moving-between-frames) | Frames jumped by Ctrl+Left and Ctrl+Right (⌘ on macOS). | 10 frames | — | Right away. |  |
| [**Large step**](../guides/navigation.md#moving-between-frames) | Frames jumped by Ctrl+Shift+Left and Ctrl+Shift+Right. | 100 frames | — | Right away. |  |
| [**Frames to step through**](../guides/navigation.md#navigation-scope) | Which frames the arrow keys visit. | All frames | Go ▸ Navigate … · the seekbar's scope button | Right away. |  |
| [**Skip frames without images**](../guides/navigation.md#frames-without-images) | In a .pkg.slp whose video isn't loaded, move only between saved frames. | On | — | Right away. |  |
| [**Show seekbar graph**](../guides/navigation.md#statistic-graphs) | The statistic row above the seekbar. Hidden anyway while the video has no labels. | On | Tracks ▸ Seekbar Header ▸ Show Seekbar Graph · the graph picker's Hide Graph | Right away. |  |
| [**Seekbar graph**](../guides/navigation.md#statistic-graphs) | The statistic drawn above the seekbar. | Instance Count | Tracks ▸ Seekbar Header · the seekbar's graph picker | Right away. |  |
| [**Combine values per frame by**](../guides/navigation.md#statistic-graphs) | How each instance's value becomes one value per frame. | sum | The seekbar's graph picker | Right away. |  |
| [**Playback speed**](../guides/navigation.md#the-seekbar) | How fast Play runs, relative to the frame rate below. | 1× | The seekbar's speed button | Right away. |  |
| [**Frame rate**](../guides/navigation.md#the-seekbar) | Play at the video's own frame rate (up to 60 fps), or always at 30 fps. | Video's own frame rate | — | Right away. |  |
| [**Frames kept in memory**](../guides/videos.md#memory-and-read-ahead) | Decoded frames each open video keeps for instant stepping. Fewer uses less memory. | 120 frames | — | Right away. |  |
| [**Memory for all videos**](../guides/videos.md#memory-and-read-ahead) | Decoded frames kept across all open videos. Past it, the least recently viewed video's frames go first. | 2.0 GB | — | Right away. |  |
| [**Frames decoded ahead**](../guides/videos.md#memory-and-read-ahead) | Frames an MP4 decodes past the one you jump to, ready for stepping forward. | 60 frames | — | Right away. |  |
| [**Decode ahead while playing**](../guides/videos.md#memory-and-read-ahead) | Keeps decoding ahead of the playhead so playback doesn't pause to catch up. | On | — | Right away. |  |
| [**Read ahead in image sequences**](../guides/videos.md#memory-and-read-ahead) | Reads the next few images before you reach them while stepping or playing. | On | — | Right away. |  |
| [**TIFF stack memory**](../guides/videos.md#memory-and-read-ahead) | Memory each open TIFF stack may use for decoded pages. | 256 MB | — | Right away. |  |

## Labeling

Defaults used while you add and edit instances. See [Labeling Instances](../guides/labeling.md).

| Setting | What it does | Default | Also in | Takes effect | Desktop only |
|---|---|---|---|---|---|
| [**Propagate track changes forward**](../guides/tracks.md#propagating) | Changing an instance's track also changes it on later frames. | Off | Tracks ▸ Propagate Track Labels · Shift+P | Right away. |  |
| [**Placement method**](../guides/labeling.md#placement-methods) | The starting pose of an instance added with Add Instance. | Best | Labels ▸ Instance Placement Method | Right away. |  |
| [**New nodes on existing instances**](../guides/skeletons.md#editing-in-the-panel) | State given to a node added to a skeleton that already has instances. | Match the project's format | Skeleton panel ▸ New Node (remembers your last choice) | Right away. |  |
| [**Detector Settings for new projects**](../guides/label-qc.md#detector-settings) | Which Label QC checks run, and their thresholds, in projects without their own. Button: **Edit defaults…** | — | Label QC ▸ Detector Settings ▸ Save as default for new projects | — |  |

## Keyboard shortcuts

Change, reset, import and export keyboard shortcuts. See [Keyboard Shortcuts](../reference/shortcuts.md#changing-shortcuts).

| Setting | What it does | Default | Also in | Takes effect | Desktop only |
|---|---|---|---|---|---|
| [**Shortcut keys**](../reference/shortcuts.md#changing-shortcuts) | Click a key, then press the new one. Esc cancels. | Defaults | Help ▸ Keyboard Shortcuts… | Right away. |  |

## Files & export

Export defaults, and what SLEAP keeps about your files. See [Import & Export](../guides/import-export.md).

| Setting | What it does | Default | Also in | Takes effect | Desktop only |
|---|---|---|---|---|---|
| [**Open SLP 3.0 files**](../guides/import-export.md#opening-projects) | For files with parts SLEAP can't read. Editable still asks before losing any. | Ask each time | The Open SLP format 3.0 file prompt ▸ Always open View only | Right away. |  |
| [**Dropping a project onto an open one**](../guides/import-export.md#opening-projects) | What happens when you drag a different .slp onto a window in use. | Ask each time | The Add this project? prompt ▸ Always do this | Right away. | Yes |
| [**Frames to include**](../guides/import-export.md#labels-packages) | Which frames a labels package holds unless you pick others. | Labeled + suggested frames | Export Labels Package, Upload to SLEAP Share | Right away. |  |
| [**Frame image format**](../guides/import-export.md#labels-packages) | How frames are stored inside .pkg.slp packages. JPEG files are smaller. | PNG | Export Labels Package, Extract Clip, Upload to SLEAP Share | Right away. |  |
| [**JPEG quality**](../guides/import-export.md#labels-packages) | Higher keeps more detail and makes larger files. | 95 | — | Right away. |  |
| [**SLP format for copies and packages**](../guides/import-export.md#exporting) | Auto writes SLP 2.x unless the project needs SLP 3.0. | Auto (recommended) | File ▸ Export ▸ SLP Copy…, Export Labels Package, Upload to SLEAP Share | Right away. |  |
| [**Unlabeled points in SLP 2.x**](../guides/import-export.md#exporting) | SLP 2.x can't store unlabeled points: save them hidden, or refuse. | Save as absent | File ▸ Export ▸ SLP Copy… | Right away. |  |
| [**Open exported clips when done**](../guides/videos.md#exporting-a-labeled-clip) | Plays the clip, or shows the folder when you export several. | On | File ▸ Export ▸ Labeled Clip (Video)… ▸ Open when done | Right away. | Yes |
| [**Open extracted projects when done**](../guides/import-export.md#labeled-clips) | Opens the new project made by Extract Clip. | On | Labels ▸ Extract Clip and Labels… ▸ Open the new project when done | Right away. | Yes |
| [**Legacy-codec videos**](../guides/videos.md#transcoding-desktop-only) | Whether to make a playable copy of Xvid, WMV or MPEG-2 videos. | Ask each time | The Convert legacy video prompt ▸ Always do this | Right away. | Yes |
| [**Local scrub copies for network videos**](../guides/videos.md#playback) | A small local copy keeps scrubbing smooth over network drives. | Off | — | **From now on** — For videos opened from now on. | Yes |
| [**Converted video cache**](../guides/videos.md#transcoding-desktop-only) | Copies made when legacy-codec videos are converted to play. Button: **Clear…** | — | File ▸ Clear Video Transcode Cache… | — | Yes |
| [**Video path fixes**](../guides/videos.md#when-videos-move) | Folder moves SLEAP learned when you located a video, used to find others. | — | — | — |  |
| [**Recent projects**](../guides/import-export.md#recent-projects-desktop) | Projects listed under File ▸ Open Recent. Button: **Clear list…** | — | File ▸ Open Recent ▸ Clear Recent Projects | — | Yes |

## Compute

Where jobs run, and the defaults each new training or inference run starts from. Jobs already running keep their settings. See [Training](../guides/training.md).

| Setting | What it does | Default | Also in | Takes effect | Desktop only |
|---|---|---|---|---|---|
| [**Run jobs on**](../guides/remote-compute.md#running-a-job) | Where the Training and Inference panels start: here, or the worker you used last. | This computer | Training and Inference panels ▸ Backend | **Next run** — For Training and Inference panels opened from now on. | Yes |
| [**Device**](../guides/inference.md#inference-settings) | The hardware inference runs on. | Auto | Inference panel ▸ Inference | **Next run** — From the next run. Jobs already running keep their settings. | Yes |
| [**Runtime**](../guides/inference.md#inference-settings) | The engine for exported models. Auto lets sleap-nn choose. | Auto | Inference panel ▸ Inference | **Next run** — From the next run. Jobs already running keep their settings. | Yes |
| [**Batch size**](../guides/inference.md#inference-settings) | Frames predicted at once. Larger is faster but needs more memory. | 4 | Inference panel ▸ Inference | **Next run** — From the next run. Jobs already running keep their settings. |  |
| [**Other inference settings**](../guides/inference.md#advanced-full-configuration) | Peak threshold, tracking, filters and about 50 more, as in Full Configuration. Button: **Edit defaults…** | — | Inference panel ▸ Full Configuration… | — |  |
| [**Reset inference settings**](../guides/inference.md#inference-settings) | Every inference setting back to its default, including each skeleton's. Button: **Reset…** | — | — | — |  |
| [**Accelerator**](../guides/training.md#full-configuration) | The hardware new training configs train on. | Auto | Training ▸ Full Configuration ▸ Accelerator | **Next run** — From the next run. Jobs already running keep their settings. |  |
| [**Number of devices**](../guides/training.md#full-configuration) | How many GPUs to train on. | Auto | Training ▸ Full Configuration ▸ Number of Devices | **Next run** — From the next run. Jobs already running keep their settings. |  |
| [**GPU indices**](../guides/training.md#full-configuration) | Which GPUs to train on, e.g. “1” or “0, 2”. Empty starts from GPU 0. | — | Training ▸ Full Configuration ▸ GPU Indices | **Next run** — From the next run. Jobs already running keep their settings. |  |
| [**Multi-GPU strategy**](../guides/training.md#full-configuration) | How training is split across GPUs. Only used with more than one. | Auto | Training ▸ Full Configuration ▸ Multi-GPU Strategy | **Next run** — From the next run. Jobs already running keep their settings. |  |
| [**Dataloader workers**](../guides/training.md#full-configuration) | Processes loading training data. Only used with a caching data pipeline. | 2 | Training ▸ Full Configuration ▸ Dataloader Workers | **Next run** — From the next run. Jobs already running keep their settings. |  |
| [**Data pipeline**](../guides/training.md#full-configuration) | How training frames are loaded. Caching in memory is fastest but uses RAM. | Cache in memory | Training ▸ Full Configuration ▸ Data Pipeline | **Next run** — From the next run. Jobs already running keep their settings. |  |
| [**Entity**](../guides/training.md#full-configuration) | The W&B team or user new training configs log to. | — | Training ▸ Full Configuration ▸ W&B ▸ Entity Name | **Next run** — For training configs set up from now on, unless a config names its own. |  |
| [**Project**](../guides/training.md#full-configuration) | The W&B project new training configs log to. | — | Training ▸ Full Configuration ▸ W&B ▸ Project Name | **Next run** — For training configs set up from now on, unless a config names its own. |  |
| [**Export format**](../guides/inference.md#exporting-a-model) | The format Export Model starts with. | ONNX | Predict ▸ Export Model… | **Next run** — The next time Export Model opens. Without an NVIDIA GPU it starts on ONNX. | Yes |
| [**TensorRT precision**](../guides/inference.md#exporting-a-model) | Number precision of TensorRT exports. fp16 is fast and accurate enough for most. | fp16 | Predict ▸ Export Model… ▸ Precision | **Next run** — From the next run. Jobs already running keep their settings. | Yes |
| [**Export after training**](../guides/inference.md#exporting-a-model) | Whether the Training panel exports each trained model, and to which format. | Don't export | Training ▸ Full Configuration ▸ Export Model | **Next run** — For Training panels opened from now on. Without an NVIDIA GPU, TensorRT starts on ONNX. | Yes |

## Accounts

Services SLEAP and its training tools sign in to. SLEAP keeps no copy of your Weights & Biases or Hugging Face key. See [Installation ▸ Accounts](../installation.md#accounts).

| Setting | What it does | Default | Also in | Takes effect | Desktop only |
|---|---|---|---|---|---|
| [**Weights & Biases**](../installation.md#accounts) | Logs training runs to wandb.ai when a training config turns W&B on. | — | Training ▸ Full Configuration ▸ Weights & Biases (the key for one run) | — |  |
| [**Hugging Face**](../installation.md#accounts) | Downloads pretrained backbones and models that need an account. | — | — | — |  |
| [**SLEAP Share**](../installation.md#accounts) | Uploading projects to slp.sh and listing your uploads. | — | File ▸ Upload to SLEAP Share…, File ▸ Open from SLEAP Share / URL… | — |  |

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
| [**Update channel**](../installation.md#release-channels) | Which SLEAP builds are offered as updates. Help links follow it too. Reset leaves it alone. | Stable | — | **Next update check** — At the next update check. | Yes |
| [**Dev branch**](../installation.md#dev-branches) | The branch Dev updates come from. Lists the branches that have a build. Reset leaves it alone. | main | — | **Next update check** — At the next update check. | Yes |
| [**Auto-update**](../installation.md#updating) | Download new versions in the background and install them when you quit. Never while SLEAP is open. | Off — just tell me | — | **Next update check** — At the next update check. | Yes |
| [**sleap-nn channel**](../installation.md#keeping-sleap-nn-up-to-date) | Which sleap-nn is offered when you install or update it. | Latest (includes pre-releases) | — | **Next update check** — At the next update check. | Yes |
| [**sleap-nn branch**](../installation.md#dev-branches) | The branch sleap-nn is installed from on its Dev channel. | main | — | **Next update check** — At the next update check. | Yes |
| [**sleap-connect channel**](../installation.md#keeping-sleap-nn-up-to-date) | Which sleap-connect is offered when you install or update it on this computer. | Latest (includes pre-releases) | — | **Next update check** — At the next update check. | Yes |
| [**sleap-connect branch**](../installation.md#dev-branches) | The branch sleap-connect is installed from on its Dev channel. | main | — | **Next update check** — At the next update check. | Yes |
| [**Python interpreter**](../installation.md#environment-setup) | The Python that runs training and inference on this computer. Reset leaves it alone. | — | — | **Next run** — From the next run. Jobs already running keep their settings. | Yes |

## Privacy & integrations

What SLEAP sends, and what may control it. See [Usage Data](../usage-data.md).

| Setting | What it does | Default | Also in | Takes effect | Desktop only |
|---|---|---|---|---|---|
| [**Share usage data**](../usage-data.md#turning-it-off) | Anonymous feature counts and errors. Never file names, paths or anything you typed. Reset leaves it alone. | On | Help ▸ Share Usage Data | Right away. |  |
| [**Allow AI apps to control SLEAP**](../installation.md#ai-apps) | Lets AI apps on this computer work with the open project, as far as the levels below allow. Asks first. | Off | — | Right away. | Yes |
| [**AI apps**](../installation.md#ai-apps) | Connect an AI app, review what it suggested, and revoke apps you allowed. | — | Environment panel ▸ AI apps | — | Yes |
| [**Suggest**](../installation.md#ai-apps) | Propose changes. Nothing changes until you accept them. Asks first. | On | Environment panel ▸ AI apps | Right away. | Yes |
| [**Navigate**](../installation.md#ai-apps) | Move your view: frames, instances, panels, Label QC and recent projects. Asks first. | Off | Environment panel ▸ AI apps | Right away. | Yes |
| [**Edit**](../installation.md#ai-apps) | Change labels directly. Each change is one Undo step named after the app. Asks first. | Off | Environment panel ▸ AI apps | Right away. | Yes |
| [**Run jobs**](../installation.md#ai-apps) | Train, predict and save on this computer. SLEAP asks you before each one. Asks first. | Off | Environment panel ▸ AI apps | Right away. | Yes |

## Advanced

Where your preferences are kept, and resetting them. See [Preferences](../guides/preferences.md#where-preferences-are-kept).

| Setting | What it does | Default | Also in | Takes effect | Desktop only |
|---|---|---|---|---|---|
| [**Preferences folder**](../guides/saving.md#where-preferences-live) | Opens ~/.sleap/app, which keeps a backup copy of these preferences. Button: **Open folder** | — | — | — | Yes |
| [**Export preferences**](../guides/saving.md#where-preferences-live) | Saves your preferences to a file. Never sign-ins, recent files or projects. Button: **Export…** | — | — | — |  |
| [**Import preferences**](../guides/saving.md#where-preferences-live) | Loads preferences from an exported file. Lists what will change first. Button: **Import…** | — | — | — |  |
| [**Reset all preferences**](../guides/preferences.md#resetting) | Puts every preference back to its default. Lists what will change first. Button: **Reset…** | — | — | — |  |
