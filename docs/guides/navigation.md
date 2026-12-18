# Navigation

## Moving between frames

| Action | Shortcut |
|---|---|
| Next / previous frame | ++right++ / ++left++ |
| ± 10 frames | ++cmd+right++ / ++cmd+left++ (++ctrl+right++ / ++ctrl+left++) |
| ± 100 frames | ++cmd+shift+right++ / ++cmd+shift+left++ (++ctrl+shift+right++ / ++ctrl+shift+left++) |
| First / last frame | ++home++ / ++end++ |
| Go to Frame… | ++cmd+j++ / ++ctrl+j++ |
| Select to Frame… | ++cmd+shift+j++ / ++ctrl+shift+j++ |

The ± 10 and ± 100 jumps are the default **medium** and **large** step sizes.
Change them in **Preferences ▸ Navigation & playback** (**Go ▸ Frame Step
Sizes…** opens it there); a change applies at once.

## Jumping to frames that matter

Scrubbing frame by frame through a 30-minute video is not a workflow. These jump
straight to the frames you care about:

| Target | Shortcut |
|---|---|
| Next / previous **labeled** frame | ++alt+right++ / ++alt+left++ |
| Next / previous **user-labeled** frame | ++cmd+u++ / ++cmd+shift+u++ (++ctrl+u++ / ++ctrl+shift+u++) |
| Next / previous **suggestion** | ++bracket-right++ / ++bracket-left++ |
| Next **track spawn** frame | ++cmd+e++ / ++ctrl+e++ |
| Last interacted frame | ++cmd+a++ / ++ctrl+a++ |

"User-labeled" excludes frames that only carry predictions — useful when you want
to review your own work rather than a model's.

"Track spawn" frames are where a new track identity first appears, which is where
tracking errors usually originate.

### Navigation scope

Three options in the **Go** menu restrict what ++right++ / ++left++ step through:

- **Navigate All Frames** — every frame in the video
- **Navigate Labeled Frames Only** — skip everything unlabeled
- **Navigate Suggested Frames Only** — only the frames in the Suggestions list
- **Navigate Imaged Frames Only** — only frames whose pixels are actually present (useful
  in `.pkg.slp` projects with a sparse set of embedded images)

### Frames without images

A `.pkg.slp` usually stores images for only some frames, typically the labeled ones.
While the package's original video isn't loaded, every other frame would be blank, so
with **Navigate All Frames** chosen the app moves only between the frames that have an
image:

- ++right++ / ++left++ and the larger steps go to the next or previous saved frame
  (a step of 10 moves 10 saved frames)
- Playback plays through the saved frames only
- Clicking or dragging the seekbar, **Go to Frame…**, and the first/last frame buttons
  land on the nearest saved frame
- Jumps to a particular labeled frame or suggestion still go to exactly that frame

The frame number shown is always the frame's number in the original video. The scope
button at the left of the transport controls lights up with the image icon while this is
happening; hover it for the details. Turn it off with **Preferences ▸ Navigation ▸ Skip
frames without images**. Once the video is linked to its original file (**Videos ▸
Replace Video**), every frame has an image again and navigation goes back to normal.

### Marks

Drop a mark on the current frame with ++cmd+m++ / ++ctrl+m++ and come back to it
with ++cmd+shift+m++ / ++ctrl+shift+m++.

## The seekbar

The bar under the video is more than a scrubber:

- **Labeled-frame marks** show where work already exists
- **Track occupancy bars** show which identities are present when
- **Snap to labeled frame**: a click near a labeled frame lands on it
- **Select a range**: ++shift++ + drag from the current frame. Several commands
  act on the selected range, such as Propagate Track Labels and
  **Labels ▸ Extract Clip and Labels…**
- **Play / pause** with ++space++ (a quick tap: holding ++space++ still switches between pan and select)
- **Playback speed** from 0.25× to 8×

### Statistic graphs

**Tracks ▸ Seekbar Header** plots a per-frame statistic behind the seekbar, so
you can *see* where a video gets hard:

| Graph | What it shows |
|---|---|
| **Instance Count** | How many instances are on each frame |
| **Point Displacement** | How far points moved from the previous frame |
| **Primary Point Displacement** | The same, for the skeleton's first node only |
| **Tracking Score** | Confidence of the track assignment |
| **Instance Score** | Model confidence per instance |
| **Point Score** | Model confidence per point |
| **Number of predicted points** | Predicted point count per frame |
| **Min Centroid Proximity** | How close together the closest two animals get |

Where several of these have a **reduction** (sum, mean, max, min), the app keeps
your choice when you switch graphs if the new graph supports it.

The graph row hides itself while the video has no labels to graph (a new
project with an empty video). To hide it yourself, use **Hide Graph** at
the bottom of the graph picker, **Tracks ▸ Seekbar Header ▸ Show Seekbar
Graph**, or **Preferences ▸ Navigation & playback ▸ Show seekbar graph** (the
last two bring it back).

Spikes in point displacement and dips in min centroid proximity are where
tracking breaks — jump there and check.

## Large predictions files

A predictions file with many nodes and many frames is mostly poses: a
747-node skeleton over 120,000 frames is 2.3 GB of them. The desktop app opens
such a project from its small tables (frames, instances, videos, skeleton) in
a few seconds, and reads the poses in the background. The status bar shows
**Loading poses** with a percentage until they are all in.

- You can move around right away. The frames around the playhead are read
  first, so a frame you jump to gets its poses within a moment; until then it
  shows the image without them.
- Editing, saving and exporting wait for the rest of the poses, with a
  message saying so.
- Over a network drive only the parts of the file being read cross the wire.

This applies to projects saved in SLP format 3.0 (sleap-io 0.10 and later)
over 64 MB. Files in the older layout are read in full before they open.

## Multiple videos

Projects can hold many videos. The **Videos** panel lists them; switch with:

| Action | Shortcut |
|---|---|
| Next video | ++alt+shift+right++ |
| Previous video | ++alt+shift+left++ |

See [Videos](videos.md) for adding, replacing, and resolving them.
