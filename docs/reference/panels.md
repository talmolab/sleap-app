# Panels

Panels live in a column beside the video. Click a panel's icon in the sidebar
strip to open it. The **Panels** menu chooses which panels' icons appear in the
strip — tick or untick each one.

Whether several panels can be open at once, and which side of the window the
column sits on, are set in **Preferences ▸ General**; **View ▸ Panels ▸ Reset to
Defaults…** restores the layout.

| Panel | What it's for |
|---|---|
| **Videos** | List, switch between, and remove the project's videos |
| **Skeleton** | Nodes, edges, and symmetries — [guide](../guides/skeletons.md) |
| **Instances** | The current frame's instances, with track, type, and score |
| **View** | Intensity, colormap, rotation and the overlay toggles, with links to the display settings in Preferences — [guide](../guides/view.md) |
| **Suggestions** | Generate and work through frames worth labeling — [guide](../guides/suggestions.md) |
| **Frames** | Every labeled frame in the project, with instance counts and prediction scores |
| **AI labeling** | Label with AI help, picking the kind in a dropdown. **Pose labeling**: copy the prompt into an AI app's chat, then review its poses frame by frame, keypoint by keypoint, and accept them (desktop only) — [guide](../installation.md#labeling-frames-with-an-ai-app). **Box labeling**: copy the prompt into an AI app's chat; it proposes boxes with categories (and any new category, which you accept first), drawn dashed on the video; tick the ones to keep, fix a category, then **Accept selected & next** (A) or **Reject all & next** (X) (desktop only) — [guide](../installation.md#labeling-boxes-with-an-ai-app). **Segmentation (boxes → SAM)**: pick a **Category**, then draw boxes around animals on any frames (a press on a box still edits it), or add boxes already in the project (the selected one, this frame's, every frame's; also the Boxes list's SAM column). The queue table lists each box by frame; a row takes you to it, ✕ takes it out. Press **Segment** and keep drawing while SAM outlines them (on desktop with sleap-nn on this computer — SAM3, no sign-in, needs sleap-nn's `sam3-onnx` extra; in the browser in the app with WebGPU). Then review the masks frame by frame: set each one's category and name, **Edit** it with the brush or eraser (it stays in review, marked edited), **Accept & next** (A) keeps the ticked ones as masks, **Reject & next** (X) deletes them. Moving or resizing a box whose mask is still in review redoes its mask. To accept or delete many predicted masks at once by score, use **Labels ▸ ROIs and Masks ▸ Accept Predicted Masks…** / **Delete Predicted Masks…**. The **Category** is shared with the brush and the Boxes list; picking one also gives it to queued boxes that have none. Boxes stay as box labels |
| **Training** | Configure and run sleap-nn training — [guide](../guides/training.md) |
| **Inference** | Configure and run predictions — [guide](../guides/inference.md) |
| **Environment** | Python toolchain setup via `uv`: installs, updates and status (desktop only). It shows the update channels and the interpreter (change those in **Preferences ▸ Updates & environment**), and whether AI apps may control SLEAP (switched in **Preferences ▸ Privacy & integrations**), with the same AI app controls as there — [guide](../installation.md#environment-setup) |
| **Connect** | Connect to remote GPU workers — [guide](../guides/remote-compute.md) |
| **Notifications** | History of toasts and messages |
| **Debug** | Internal state, for bug reports |

## Videos panel

The project's videos: switch between them, add or remove them, and locate or
replace one whose file moved. Click a row for its details: path, resolution,
frame rate, frame count, the pixel type of a 16-bit or float video, and, for a
flattened TIFF hyperstack, a note with its T × Z × C layout.

## View panel

What changes while you look at a video — see
[View & Display](../guides/view.md#intensity):

- **Intensity** — the frame's histogram with min/max handles (in the video's
  own units for 16-bit and float video), **Auto**, **Reset**, **Gamma**,
  **Invert**, and **Colormap**. Per video, never saved.
- **Rotation** — show the frame rotated by 0°, 90°, 180° or 270°.
- **Overlay** — the quick toggles of the **View** menu and **Color by**.
- **More in Preferences** — links to style, color, trails and the magnifier in
  the Preferences window.

## Frames panel

A compact, searchable table of every labeled frame — video, frame index, instance
counts, and prediction scores. It virtualizes its rows, so it stays responsive on
projects with tens of thousands of labeled frames. Click a row to go there.

Use it to audit coverage: which videos have labels, where they cluster, and which
frames only have predictions.

## Instances panel

The current frame's instances. Shows each one's track, whether it is a user label
or a prediction, and its score. Selecting a row selects the instance on the
canvas. **View ▸ Show Mean Node Score** adds a *Mean node score* column: the
average confidence of the nodes the model placed.

## Notifications panel

Toasts disappear; this doesn't. When something failed while you were looking
elsewhere — a transcode, a save, a remote job — the message is here.
++cmd+shift+d++ dismisses all active toasts.

## Debug panel

Internal application state. Not needed for normal use, but useful to screenshot
when reporting a bug. **Help ▸ Collect Diagnostics…** gathers more, in a file you
can attach directly.
