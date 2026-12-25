# Labeling Instances

An **instance** is one animal's pose on one frame: a position (and a
visible/not-visible flag) for each node in the project's
[skeleton](skeletons.md).

## Adding an instance

| How | What it does |
|---|---|
| ++cmd+i++ / ++ctrl+i++ | Add an instance using the current placement method |
| **Labels ▸ Add Instance** | Same, from the menu |
| Right-click ▸ **Add Instance** | Pick the placement method for this one instance |
| ++ctrl++-drag a node of an existing user instance | Clone it, pose and all (++ctrl++ on macOS too, not ++cmd++) |

### Placement methods

**Labels ▸ Instance Placement Method** decides the starting pose of a new
instance. Getting this right saves a lot of dragging.

| Method | Starting pose |
|---|---|
| **Best** | Centered template, offset to avoid overlapping existing instances *(default)* |
| **Template** | The skeleton's stored template pose, unmodified |
| **Force Directed** | Centered, then iteratively pushed away from existing instances |
| **Random** | Random node positions |
| **Copy Prior Frame** | The pose from the previous labeled frame |
| **Copy Predictions** | The predicted instance already on this frame |

Once you have a model, **Copy Predictions** turns labeling into correction.

## Editing

- **Drag a node** to move it. Clicking or dragging a node marks it complete
  (green).
- **Mark a whole instance complete**: ++shift++-click any of its nodes, as in
  SLEAP.
- **Move the whole pose**: hold ++alt++ and drag any node, or press ++shift+a++
  to select every node of the selected instance, then drag one of them.
- **Rotate** the selected instance: hold ++alt++ and scroll.
- **Select several nodes**: ++alt+shift++-click a node to add it to the
  selection, or remove it; hold ++space++ and drag on empty canvas to draw a
  selection box (hold ++shift++ too to add to the selection). In select mode
  (++p++), a plain drag on empty canvas draws the box.
- **Add missing nodes**: double-click a user instance to give the nodes it's
  missing a position (for example after adding a node to the skeleton). They're
  placed from your other labeled instances, as non-visible nodes to drag into
  place, as in SLEAP.
- **Merge two instances**: when one animal ended up as two partial instances,
  select the one to keep and choose **Labels ▸ Merge Instance** (++shift+m++).
  It takes the other instance's nodes for any the selected one is missing, then
  removes the other. With more than two user instances on the frame, pick the
  one to merge in: right-click ▸ **Merge Instance with**, or ++cmd++/++ctrl++-click
  a second row in the **Instances** panel (the first row picked is kept).
- **Right-click** an instance's body, or empty canvas, for the context menu:
  add, copy, paste, delete or merge instances, assign a track, and mark the
  frame negative. Right-clicking a single node flips its visibility instead.
- **Delete** or **Backspace** deletes the selected instance when all of its
  visible nodes are selected.
- **Node placement mode** (++shift+n++, or **View ▸ Node Placement Mode**) is for
  clicking nodes down one at a time rather than dragging a pre-posed template.
  Click to place the current node, ++tab++ / ++shift+tab++ to pick another, and
  ++escape++ to leave.

### Visibility

Nodes that are genuinely occluded should be marked **not visible** rather than
parked somewhere plausible — a guessed point is training signal that says the
part is *there*, which it isn't.

- To mark a node non-visible, right-click it, or press ++v++ with the pointer
  over it. Do the same again to make it visible.
- With several nodes selected, ++v++ sets them all to the same state: visible,
  unless more than half of them already are, in which case all become
  non-visible.
- ++shift+v++ toggles **View ▸ Show Non-Visible Nodes**: whether non-visible
  nodes are drawn at all, as hollow markers. Only nodes that still have a
  position can be drawn; a node with no position (common in files from older
  tools and in predictions) never is, so on such frames the toggle changes
  nothing and the **View** panel says so.
- **View ▸ Show Non-Visible Nodes For** picks whose are drawn: **All
  instances**, or **Selected instance only**, to check one animal's occluded
  parts without the others' cluttering the frame. Picking one turns Show
  Non-Visible Nodes on.
- **View ▸ Show Only Selected Instance** hides every other instance on the
  frame, to review one animal at a time. Until you select one, the frame's
  first instance is shown; pick another in the Instances panel to switch.

The two "selected" choices follow the selection, so they never leave anything
hidden behind them: turn them off and the frame is drawn as before. Both are
also in the **View** panel and in Preferences ▸ Display.

The **Instances** panel has three toggles per row that override these for one
instance until you change frame: **show** hides or shows it, **solo** shows only
it, and **show inv** shows or hides its non-visible nodes. **show** and
**solo** are off while Show Only Selected Instance is on, since it already
decides what is shown.

## Selecting

| Action | Shortcut |
|---|---|
| Select next instance | ++grave-accent++ |
| Select next / previous instance and zoom to it | ++shift+down++ / ++shift+up++ |
| Clear selection | ++escape++ |

Clicking an instance on the canvas selects it; the **Instances** panel lists the
current frame's instances with their track, type, and score.

## Copy and paste

| Action | Shortcut |
|---|---|
| Copy instance | ++cmd+c++ / ++ctrl+c++ |
| Paste instance | ++cmd+v++ / ++ctrl+v++ |
| Copy instance **track** | ++cmd+shift+c++ / ++ctrl+shift+c++ |
| Paste instance **track** | ++cmd+shift+v++ / ++ctrl+shift+v++ |

Copying a *track* copies the identity assignment rather than the pose — see
[Tracks](tracks.md).

## Deleting

| Action | Shortcut |
|---|---|
| Delete selected instance | ++cmd+backspace++ / ++ctrl+backspace++ |
| Delete instance **and** its track | ++cmd+shift+backspace++ / ++ctrl+shift+backspace++ |
| Delete predictions inside a dragged area, on every frame of this video | ++cmd+k++ / ++ctrl+k++ |

The **Labels** menu has the bulk options:

| Menu item | Deletes |
|---|---|
| **Delete Predictions on Current Frame** | Every prediction on this frame |
| **Delete Predictions…** | Predictions matching one filter: low score, outside a frame range, or beyond max instances per frame (each in **this video**); on user-labeled frames (this video or all videos; only the unlinked duplicates, or all); by track or instance type (all videos) |
| **Delete Predictions from Clip…** | Predictions in the frame range selected on the seekbar (shift-drag), in this video |
| **Delete Predictions from Area…** (++cmd+k++ / ++ctrl+k++) | Predictions with all their points inside a rectangle you drag, on **every frame of this video** — for a static false detection such as a reflection |
| **Delete All Predictions…** | Every prediction in the project, after a confirm |

These match PyQt SLEAP's commands of the same name. They delete predictions
only: user instances stay, and so do negative frames. **Outside a frame
range** keeps the range you enter and deletes the rest of this video's
predictions. Each delete is one undo step.

## Working with predictions

Predicted instances are drawn distinctly from user labels (**View ▸ Color
Predicted Instances** changes how). They are suggestions until you accept them.

| Action | How |
|---|---|
| Accept one prediction | Double-click it; hold ++shift++ to mark every node complete too |
| Accept all on this frame | ++cmd+shift+a++ / ++ctrl+shift+a++, or **Labels ▸ Accept All Predictions on Current Frame** |
| Accept all in the project | **Labels ▸ Accept All Predictions** |

Accepting converts a `PredictedInstance` into a user-labeled `Instance` — which
is what training actually consumes.

A prediction and the predicted box linked to it (from a top-down box model)
are one detection: accepting either accepts both. Accepting a pose turns its
box into a user box, and accepting a box (✓ in the Boxes list, **Accept all**
there, or **Labels ▸ Bounding Boxes ▸ Accept Predicted Boxes…**) turns its pose
into a user pose. A predicted box on a pose you labeled yourself (from **Detect
Boxes**) stays predicted until you accept the box.

## Negative frames

**Labels ▸ Mark Frame as Negative** (++n++, or right-click the video) records
that a frame genuinely contains no animals. Marking a frame that still has
instances asks first, then removes them (undo brings them back), and adding an
instance to a negative frame unmarks it. A negative frame shows a red border
with a "Negative Frame" label on the video and a red tick on the seekbar, and it
counts toward the status bar's labeled total, e.g. "Labeled: 6 (2 negative
frames)".

**Why mark them?** A model only ever trained on frames with animals can "see"
animals in empty frames: a shadow, bedding, an empty corner. Negative frames
are examples of what *nothing* looks like, which teaches a model not to
detect animals there.

A negative frame is not the same as an **empty** frame. An empty frame is one
where you deleted every instance: it says nothing, and training skips it. A
negative frame is a deliberate statement that there are no animals. That's why
marking one asks before removing instances: marking a frame with an animal on
it would teach the model the wrong thing.

!!! note "Enabling negative frames in training"

    `sleap-nn` skips negative frames by default. To train on them, enable **Use
    Negative Frames** (and optionally adjust **Negative Loss Weight**) under
    **Data** in the training [Full Configuration…](training.md#full-configuration)
    dialog. This applies to centroid, single-animal, bottom-up, and box-detector
    models; it has no effect on centered-instance or top-down-ID cropping
    models.

## Frames done for one target

A project can label several **targets**: skeletons (say a mouse and a pellet)
and box categories. A negative frame speaks for every target at
once, so it can't say "this frame is finished for the mouse, but nobody has
labeled the pellet yet". Marking a frame **done** for a target says that every
one of that target on the frame is labeled; done with none of it labeled means
the target isn't there (a negative frame for that target only).

In a project with two or more targets, the status bar shows **Done for:**
followed by one chip per target (✓ done, ☐ not yet). Click a chip to mark or
unmark the frame on screen. ++d++ (or **Labels ▸ Mark Frame Done for …**, or
right-click the video) marks it for the **current target**: the active
skeleton, or the Box tool's category while the Box tool is on. Projects with a
single target don't show any of this.

**Why mark them?** Once any frame is marked done for a target, that target's
models [train only on frames done for it](training.md#frames-done-for-a-target),
so a pellet model never learns from a frame where the pellet simply wasn't
labeled yet. [Label QC](label-qc.md#structural-checks) also checks only the
frames done for it. The [Suggestions](suggestions.md#managing-the-list) panel
can list the suggested frames not done yet for a target.

Marks follow a renamed skeleton or category and go away with a removed one.
They are saved in the frame's metadata, so a project with marks saves in SLP
format 3.0 (you're asked once when an older file would be upgraded). Python
reads them with `json.loads(frame.metadata["sleap_app.done_for"])`.

## Undo

Every edit goes through a command with a frame-level snapshot, so ++cmd+z++ /
++ctrl+z++ and ++cmd+shift+z++ / ++ctrl+shift+z++ work across the whole editing
surface — not just node drags.

## Hints

**Show hints during labeling** (Preferences ▸ General) puts contextual tips on screen as you
work. **Help ▸ Labeling Tips…** opens the full list any time.
