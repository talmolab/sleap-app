# View & Display

Quick toggles (what is shown, zoom, text size) are in the **View** menu and the
**View** panel. Lasting display settings — style, color, sizes, trails, the
magnifier — are in **File ▸ Preferences…** (++cmd+comma++), on the **Display**
and **Magnifier & trails** pages; the **View** panel links to each of them.
Changes there show on the canvas as you make them.

## Zoom and pan

| Action | Shortcut |
|---|---|
| Fit view to instances | ++cmd+equal++ / ++ctrl+equal++ |
| Fit view to selection | **View ▸ Fit View to Selection** |
| One video pixel per screen pixel | **View ▸ Actual Size (1:1)** |
| Zoom to the selected instance once | **View ▸ Zoom to Selection**, or ++shift+up++ / ++shift+down++ to select and zoom |
| Reset view | ++r++ |
| Toggle pan mode | ++p++ |

**Fit View to Instances**, **Fit View to Selection** and **Actual Size (1:1)**
are checkboxes that stay on, and only one can be on at a time:

- **Fit View to Instances** re-fits to every instance each time the frame changes.
- **Fit View to Selection** zooms to the selected instance when you turn it on,
  then again each time the frame changes. Moving to another frame clears the
  selection, so the view follows the same *track* there — handy for stepping
  through one animal. It doesn't zoom when you click or drag on the current
  frame. Untracked instances can't be followed to the next frame.
- **Actual Size (1:1)** shows one video pixel per screen pixel, keeping the
  middle of the view where it is. Unchecking it (or pressing ++r++) shows the
  whole frame again.

With the mouse and trackpad:

| Gesture | Does |
|---|---|
| Scroll (wheel or two-finger) | Zoom toward the pointer |
| ++shift++ + scroll, or scroll sideways | Pan |
| ++ctrl++ + scroll | Zoom toward the pointer (++ctrl++ on macOS too) |
| Trackpad pinch | Zoom, in Chrome and Edge |
| Drag on the frame | Pan (in pan mode, the default) |
| Click | Select the instance or prediction under the pointer, or clear the selection |
| Middle-button drag | Pan |
| Hold ++space++ and drag | Draw a selection box in pan mode; pan in select mode (a quick tap of ++space++ plays or pauses instead) |
| ++alt++ + drag on empty canvas | Draw a box and zoom to it; ++alt++ + double-click resets the zoom. Either turns off **Fit View to Instances** |
| Double-click empty canvas | Add an instance there |

**Pan mode** is on by default. It changes only what a drag on empty canvas
does: a plain drag moves the view, and ++cmd++ / ++ctrl++-drag on empty canvas
zooms by dragging. Everything else works as in select mode: a click selects,
you drag nodes and box corners, placement clicks place nodes, ++ctrl++-drag on
an instance clones it, ++alt++-drag on a node moves the instance, and
double-clicking empty canvas adds an instance. In pan mode, ++space++-drag
draws a selection box. **View ▸ Default to Pan Mode** (++p++) switches to
select mode, where a plain drag on empty canvas draws a selection box and
++space++-drag pans. To reset the view, press ++r++.

Scrolling zooms by default. If you'd rather pan with a two-finger trackpad
swipe, set **Preferences ▸ Display ▸ Scroll wheel** to **Pan**; then
++ctrl++ + scroll (or a pinch) zooms.

Two aids for precision work:

- **Crosshair when zoomed** (Preferences ▸ Display) — draws crosshairs so you can line a point up exactly
- **Magnifier When Moving Nodes** — a zoomed view in the top-right corner of the
  video while you drag a node, while you place nodes, or while you hold
  ++shift++. The magnifier button on the video turns it on and off too, and the
  **Magnifier & trails** page of Preferences sets its size and zoom.
- **Play neighboring frames in the magnifier** (Preferences ▸ Magnifier & trails) — while the magnifier is up from
  holding ++shift++ or placing nodes (not while dragging), it loops through the
  frames around the current one, so you see the motion around the point you're
  labeling. On the same page, choose earlier and/or later frames and how
  many on each side (1–10, default 2).

## What gets drawn

| Toggle | Shortcut |
|---|---|
| Show instances | ++h++ |
| Show node names | ++t++ |
| Show track names | ++shift+t++ |
| Show edges | ++cmd+shift+tab++ |
| Show non-visible nodes | ++shift+v++ |
| Show mean node score | **View ▸ Show Mean Node Score** |

**Show Mean Node Score** adds a *Mean node score* column to the
[Instances panel](../reference/panels.md): the average confidence of the nodes
the model placed (nodes without a position are left out). It differs from the
*Score* column, which is the model's confidence in the whole instance. User
instances show "--".

Two more choices narrow what is drawn while you review (also in the **View**
panel and Preferences ▸ Display; see [Visibility](labeling.md#visibility)):

| Choice | Shows |
|---|---|
| **View ▸ Show Non-Visible Nodes For ▸ All instances** | Every instance's non-visible nodes (the default) |
| **View ▸ Show Non-Visible Nodes For ▸ Selected instance only** | Only the selected instance's non-visible nodes |
| **View ▸ Show Only Selected Instance** | Only the selected instance (the first one until you select one) |

## Intensity

The **Intensity** section of the **View** panel changes how the video's pixels
are shown. It never changes the video, exported clips, or embedded frames.

- **Histogram with min/max handles** — drag the red (min) and teal (max) lines,
  or type **Min**/**Max**. Pixels at or below min are black, at or above max
  white, and the range between is stretched to fill it.
- **Auto** — sets min and max from the current frame, leaving 0.35% of its
  pixels saturated at each end (like ImageJ's Auto).
- **Reset** — back to the video's own window, gamma 1, not inverted.
- **Gamma** — bends the curve between min and max: below 1 brightens the dark
  range, above 1 darkens it. The curve is drawn over the histogram.
- **Invert** — dark becomes bright.
- **Colormap** — grayscale, viridis, magma, inferno, plasma or turbo, applied
  after everything above. On a color video the colormap colors each pixel's
  brightness.

For an ordinary 8-bit video the range is 0-255 and nothing is applied until you
change something. For a 16-bit or float video (a TIFF stack or raw HDF5 movie)
the histogram, the handles and the Min/Max boxes use the video's real values
(for example 0-65535 counts), with decimal steps for float data, and the
section names the pixel type. Such a video opens with an automatic window
taken from a few of its frames, so the first frame already looks right.

The window is shared while you switch between videos of the same kind. Switching
to a video with a different pixel type or value range resets it to that
video's own window.

## Rotation

The **Rotation** section of the **View** panel turns the displayed frame by 0°,
90°, 180° or 270°. Labels are placed and stored in the video's own coordinates
whatever the rotation.

## Color

**Color by**, in the **View** panel, decides what the palette is spent on (it
resets when SLEAP restarts):

| Mode | Distinct colors per |
|---|---|
| **Auto (Node / Track)** | Nodes when there are no tracks, tracks when there are |
| **Tracks** | Identity — the right choice for reviewing tracking |
| **Instances** | Instance — useful on frames with several untracked animals |
| **Nodes** | Body part — useful for checking a skeleton |
| **Edges** | Connection |

**Palette** (Preferences ▸ Display) picks the colors. The list shows each palette's colors
and groups them by what they're good for:

| Group | Palettes | Use them for |
|---|---|---|
| **SLEAP** | Standard (the default), Five+, Alphabet | Matching PyQt SLEAP |
| **General** | Tableau 10, Observable 10 | Up to ten animals or body parts |
| **Colorblind-safe** | Okabe–Ito, Tol Bright, Tol Vibrant, Tol Muted | Colors that stay apart with red–green color blindness |
| **Many identities** | Glasbey, Glasbey Light, Glasbey Dark | 20 or more tracks: 256 colors each, every one as different as possible from those before it. **Glasbey Light** is the one to use on dark video and **Glasbey Dark** on bright video |
| **Gradients** | Turbo, Viridis, Rainbow | Coloring by **Nodes** or **Edges** along a skeleton |

When there are more tracks or instances than colors, the palette starts over from its
first color. Gradients work differently for nodes and edges: they spread over the
skeleton, so the first node gets one end of the gradient and the last node the other,
however many nodes there are. For tracks and instances a gradient's colors repeat like
any other palette's, so a track keeps its color when you add another.

A labeled clip (**File ▸ Export ▸ Labeled Clip (Video)…**) has its own palette list,
PyQt's, so a clip looks the same as one rendered by PyQt SLEAP. A clip starts on the palette of the same
name when there is one (Tableau 10, Viridis, Rainbow, Glasbey), and on Tableau 10
otherwise.

**Color predicted instances** (Preferences ▸ Display, or the quick toggle
**View ▸ Color Predicted Instances**) controls whether predictions get the same
color treatment as user labels, or are drawn distinctly so you can tell at a
glance what still needs accepting.

## Sizing

Style and sizes are on Preferences ▸ **Display**; trails on **Magnifier & trails**.

- **Edge Style** — **Line** or **Wedge** (wedges make direction along a chain
  readable)
- **Marker Size** — how big the node markers on your labels are
- **Marker Outline** — width of the ring around each marker; **0** draws none
- **Marker Outline Color** — the instance's own color, **White** or **Black**
  (white or black keeps markers visible on fur of the same color)
- **Marker Fill** — how solid the inside of each marker is; **0%** leaves a ring
- **Edge Width** and **Edge Opacity** — the lines between your labels' nodes
  (these replace the old **Bold Lines** switch: bold lines were a 4 px edge
  width and a 2 px outline, and anyone who had it on keeps that look)
- **Node Label Size** — how big node name text is
- **Pose Opacity** — 100%, 75%, 50% or 25%, to see the animal under the pose
- **Trail Length** — how many frames of motion history to draw behind each tracked instance
- **Trail Node** — what the trail follows: **Centroid** (the middle of the
  visible nodes) or one skeleton node, e.g. the head
- **Fade Older Trail Segments** — on by default; older parts of the trail are
  fainter. Off draws the whole trail at one opacity.
- **Trail Opacity** — 25%, 50%, 75% or 100%
- **Trail Width** — 1–8 px (default 4), in screen pixels, so it looks the same
  at any zoom

Exported clips (**File ▸ Export ▸ Clip**) start from the same trail settings,
marker size, edge width and marker outline; the export dialog can change them
for the clip alone.
- **Text Size** — the whole UI's text scale (**View ▸ Text Size**:
  ++cmd+shift+equal++ / ++cmd+minus++, and **Reset to Default**; or Preferences ▸ General)

## Predictions

Predicted instances have their own marker and edge style (Preferences ▸
**Display** ▸ Predictions), so a frame full of predictions stays readable and
you can still tell them from your labels at a glance:

- **Prediction Marker Size** — 3 px by default, smaller than your labels' 4 px
- **Prediction Marker Outline** and **Prediction Outline Color** — a 1 px
  black rim by default, so dots stay visible on light fur and dark backgrounds
- **Prediction Marker Fill** — 90% by default: small solid dots, not rings.
  Their color is yellow, or the track or instance color with
  **Color predicted instances** on
- **Prediction Edge Width** and **Prediction Edge Opacity** — 1 px at 50% by
  default
- **Dashed Prediction Edges** — off by default; dashes only show with the
  **Line** edge style

**Reset** on the Display page puts all of these back to their defaults.

## Layout

- **Side Panel** — show or hide the panel column
- **Panels on the** left or right (Preferences ▸ General) — move it to the other side
- **Allow several panels open at once** (Preferences ▸ General) — open several
  panels at once instead of one at a time
- **Panels ▸ Reset to Defaults…** — put the layout back

The **Panels** menu opens any individual panel; see the
[panels reference](../reference/panels.md).
