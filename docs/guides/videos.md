# Videos

## Opening a video on its own

You don't need a project to look at a video. Any of these opens it straight
into the viewer — frame stepping, zoom and pan, the seekbar and the **View**
panel all work — inside a new, untitled project:

- **File ▸ Open Video…** (++cmd+shift+o++), or **Open Video…** on the Welcome
  screen. Pick several files to open them together as one project. The picker
  also takes TIFF stacks and still images (see below).
- **File ▸ Open Image Folder…** — every image directly inside a folder, as one
  video.
- Drag a video, a TIFF stack, images, or a folder of images onto the Welcome
  screen.
- Desktop: **Open With ▸ SLEAP** on a video in your file manager, or pass the
  video's path when launching the app — the same ways a `.slp` opens.

The window title shows the video's name, as **Untitled (clip.mp4)**. Nothing is
written anywhere while you only look: closing or opening something else
doesn't ask to save, and no draft is kept for recovery. Once you start
labeling — add a node or an instance — it becomes unsaved work like any other
project, and **File ▸ Save As…** writes a `.slp` that includes the video.

To give a new project a skeleton template first, use **New Project** instead.

Dropping a video onto a window that already has a project asks whether to add
it to that project or, on desktop, open it on its own in a new window.

A raw HDF5 movie (`.h5`/`.hdf5`) opens directly when it holds one movie whose
channel order is clear from its shape. If it holds several, or the order can't
be told, the **New Project** dialog opens with it listed so you can pick the
dataset and **channels first** / **channels last**.

### TIFF stacks

A `.tif`/`.tiff` file opens as a video with one frame per page — a multi-page
stack from a microscope or camera, or a single image as a 1-frame video. Stacks
are read lazily, a page at a time, so a multi-gigabyte file opens without being
loaded into memory. Uncompressed, LZW, Deflate/zlib and PackBits TIFFs with
8/16/32-bit integer or 32/64-bit float samples (grayscale, RGB or palette)
open; anything else (for example JPEG-compressed TIFF) shows a message that
names the problem and how to re-save the file (e.g. in Fiji, **File ▸ Save As ▸
Tiff…**).

16-bit and float stacks keep their real values: the **Intensity** section of
the **View** panel shows the histogram and the min/max window in those units
(see [View & Display](view.md#intensity)). Exported clips and embedded frames
use the stack's automatic display range, not the window you set.

ImageJ and OME-TIFF hyperstacks with several Z slices or channels open
flattened: every plane is one frame (for ImageJ, channel varies fastest, then
slice, then time). The **Videos** panel's details show the pixel type and a
note with the T × Z × C layout. There are no separate Z or channel sliders.

If a stack saved from Python opens with the wrong frames, the file doesn't say
which axis is time. Save it again with time first and its axes named, for example
`tifffile.imwrite("stack.tif", stack, metadata={"axes": "TYX"})`.

A `.slp` saved with a TIFF stack records it the way Python sleap-io does
(`TiffVideo`), so it reopens in either. It also records how the file is split
into frames, so your labels stay on the frames you made them on. On desktop the stack is found again by
path; in the browser, locate it from the **Videos** panel like any other video.

### Image sequences

Several still images opened together — PNG, JPEG, BMP, or single-page TIFFs —
become **one** video, one image per frame, in natural order (`frame_2` comes
before `frame_10`). This works with **Open Video…**, a drop on the Welcome
screen or the window, **Add Videos**, and the **New Project** dialog:

| You open | You get |
|---|---|
| One `.tif`/`.tiff` | A TIFF stack (every page a frame) |
| One PNG/JPEG/BMP | A 1-frame video |
| Several still images (single-page TIFFs of one size) | One image-sequence video |
| Several multi-page TIFFs | One video per file |
| Videos and images together | Each video on its own, plus one sequence of the images |

A folder works too: **File ▸ Open Image Folder…**, or drop the folder (the
browser needs a Chromium-based browser to read a dropped or picked folder).
Only the images directly inside it are used, not subfolders.

On desktop a saved project points at each frame's file, so it reopens with the
frames where they are. In the browser the project records the file names only.

## Adding videos

| How | Where |
|---|---|
| Drag and drop onto the window | Open projects (on the Welcome screen this opens the video on its own — see above) |
| The video dropzone in **New Project** | New projects |
| The dropzone in the **Videos** panel — drag files onto it, or click it to browse | Open projects |
| **File ▸ Add Video from URL…** | Videos served over `https://` |

Both dropzones list the picked files with a **Grayscale** checkbox per file
(and **All grayscale** / **All RGB** for several at once). From the **Videos**
panel this list appears in an **Import Videos** dialog. Choose before you click
**Import** or **Create Project** — it can't be changed afterwards.

### Supported formats

| Extension | Opened with |
|---|---|
| `.mp4`, `.m4v` | `mp4box.js` |
| `.webm`, `.mkv`, `.mov`, `.ogg`, `.ogv`, `.ts` | MediaBunny |
| `.avi`, `.wmv`, `.mpeg`, `.mpg` | web-demuxer |
| `.seq` | the app's SEQ reader |
| `.h5`, `.hdf5` (raw movie: one rank-4 pixel array) | the app's HDF5 reader |
| `.tif`, `.tiff` | sleap-io.js's TIFF reader (stacks; see [TIFF stacks](#tiff-stacks)) |
| `.png`, `.jpg`, `.jpeg`, `.bmp` | the browser's image decoder (see [Image sequences](#image-sequences)) |

A raw HDF5 movie with 16-bit or float pixels keeps its values, like a TIFF
stack, and is shown with one automatic display range for the whole movie.

The container only gets the file open; the codec inside it still has to be one
the app can decode — see [Codecs](#codecs).

`.pkg.slp` projects carry their frames inside the file, so they open with no
video files needed at all.

## Playback

Video decoding uses [WebCodecs](https://developer.mozilla.org/en-US/docs/Web/API/WebCodecs_API).
The file is demuxed by `mp4box.js` (MP4), MediaBunny (WebM, MKV, MOV, Ogg,
MPEG-TS), or web-demuxer (AVI, WMV, MPEG), which gives frame-accurate seeking
rather than the approximate seeking you get from an HTML `<video>` element.
Playback runs at the video's own frame rate, up to 60 fps (30 fps when the
file doesn't say, or when **Preferences ▸ Navigation & playback ▸ Frame rate**
is set to 30 fps), times a playback speed from 0.25× to 8×. A high-speed video
(say 200 fps) therefore plays at 60 fps at 1×.
### Memory and read-ahead

To make stepping and playback instant, each open video keeps recently decoded
frames in memory and decodes a little ahead of where you are. A decoded frame
is uncompressed (4 bytes per pixel), so this is where most of the viewer's
memory goes: 120 frames of a 1600×960 video is about 700 MB, and every open video
keeps its own. SLEAP keeps the video you are viewing and the two you viewed
before it open, and closes the others; a closed one opens again when you go back
to it. (Image sequences, TIFF stacks and embedded frames stay open.) One total
bounds the frames of all open videos: past it, the video you viewed longest ago
gives up its frames first, and decodes them again when you come back to it. The
video you are viewing is never trimmed by the total. On a computer that runs
short of memory, lower these under
**Preferences ▸ Navigation & playback ▸ Memory & read-ahead**:

| Setting | Default | What it does |
|---|---|---|
| **Frames kept in memory** | 120 | Decoded frames each open MP4, MOV, MKV, WebM or AVI video keeps. The row shows what that costs for the open video. |
| **Memory for all videos** | 2048 MB | Decoded frames all open videos keep together, image sequences and TIFF stacks included. The row shows how many videos like the open one that holds. |
| **Frames decoded ahead** | 60 | Frames an MP4 decodes past the frame you jump to, so stepping forward from there doesn't wait. Never more than the frames kept in memory allow. |
| **Decode ahead while playing** | On | Keeps an MP4 decoding ahead of the playhead during playback. Off, playback decodes only when it runs out of frames, which can pause it briefly. |
| **Read ahead in image sequences** | On | Reads the next few images before you reach them while stepping or playing. |
| **TIFF stack memory** | 256 MB | Memory each open TIFF stack may use for decoded pages. |

Every setting applies right away, to the videos already open too: a smaller
size frees the frames over it at once. Image sequences keep built-in sizes of
their own and count toward the total. Frames embedded in a project file are not
cached, so none of this applies to them.

## Codecs

WebCodecs decodes, at 8-bit:

- H.264, HEVC/H.265
- VP8, VP9
- AV1

MJPEG works too — the app decodes it as per-frame JPEGs.

Everything else needs converting first: MPEG-1/2, MPEG-4 ASP (Xvid/DivX),
MS-MPEG4, WMV 1–3, VC-1, and **10-bit H.264/HEVC**, which WebCodecs rejects even
though it handles the 8-bit form.

### Transcoding (desktop only)

When the desktop app opens a video in a codec it cannot decode, it offers to
transcode it to H.264 MP4 once and reuse the result thereafter.

The conversion runs disk-to-disk in a native ffmpeg sidecar process — the source
bytes never enter the app's memory — so a multi-gigabyte legacy file converts at
a flat, small memory cost. The result is cached, keyed on the source file, and
written atomically, so an interrupted transcode never leaves a half-file behind.

**File ▸ Clear Video Transcode Cache…** frees that space when you no longer need it.

!!! note "In the browser"

    There is no transcoding in the browser build. Convert the file first:

    ```bash
    ffmpeg -i input.avi -c:v libx264 -pix_fmt yuv420p output.mp4
    ```

    `-pix_fmt yuv420p` matters — it is what forces 8-bit output.

## Checking a video's frames

Some videos play fine but don't **seek** reliably: jumping straight to frame N
shows a different image than playing up to it. Common causes are videos from
acquisition software, files with B-frames (frames stored out of order), and
variable frame rates. The result is labels that look shifted from the animal,
or that end up on the wrong image.

When a video opens, the app runs a quick check from what it already knows about
the file. If something looks off, the video gets a ⚠ in the **Videos** panel
("May not show every frame correctly").

For a full check, select the video and click **Check Frames…** in the
**Videos** panel. It reads every frame in order, then jumps straight to 20
frames and checks each one shows the same image. Long videos can take a few
minutes. The result says how many frames read, and lists any that couldn't be
read or that showed a different image when jumped to.

If the check finds problems, re-encode the video:

- **In the app** (desktop, and browsers that can encode the video): pick a
  quality (**High**, **Medium** or **Low**) and re-encode. The app writes a
  clean copy next to the original (`<name>.reencoded.mp4`) and offers to
  switch the project to it.
- **Otherwise** the dialog gives an ffmpeg command to run yourself, then use
  **Replace Video**. It looks like this:

    ```bash
    ffmpeg -i "input.avi" -c:v libx264 -crf 25 -preset superfast -g 30 -bf 0 \
      -pix_fmt yuv420p -fps_mode passthrough "input.reencoded.mp4"
    ```

    | Part | Why |
    |---|---|
    | `-c:v libx264` | H.264, which every reader decodes |
    | `-crf 25` | Quality: 18 is high, 25 medium, 32 low. Lower is better and bigger |
    | `-preset superfast` | Fast to encode |
    | `-g 30` | A keyframe every second (30 at 30 fps), so jumping to a frame is quick |
    | `-bf 0` | No B-frames, so frames are stored in order and seek exactly |
    | `-pix_fmt yuv420p` | 8-bit color, which [WebCodecs](#codecs) needs |
    | `-fps_mode passthrough` | Keeps every frame and its timing as-is |

Check and re-encode before you label if you can. Labels are attached to frame
numbers, so if the re-encoded copy has a different number of frames and the
video already has labels, the app won't switch to it (the labels would land on
the wrong images). The project keeps using the original.

### Trimmed MP4 and MOV videos (edit lists)

Clips cut with `ffmpeg -c copy` (stream copy) often carry an MP4/MOV edit list
that hides a few leading reference frames before the cut point. Like `ffmpeg`
and Python SLEAP, SLEAP App skips those hidden frames so frame 0 is the first
frame actually shown.

Earlier versions of SLEAP App counted those hidden frames, placing labels made
in them `N` frames too late. When you open a `.slp` project (or locate a
missing video) that already has user-made labels or suggestions on an MP4/MOV
file with hidden leading frames, the app detects them and asks per video:

- **Keep as is** *(default, and chosen if you close the prompt)* — keeps frame
  numbers unchanged. Choose this for labels made in Python SLEAP or another
  `ffmpeg`-based tool.
- **Shift N frames earlier** — moves user-made labels (instances, boxes,
  centroids, masks, label images, ROIs, negative-frame marks) and suggestions
  `N` frames earlier in one undoable step (**Edit ▸ Undo**), drops any that
  sat on hidden frames before frame 0, and leaves predictions (and user
  instances linked to a prediction on the same frame) in place.

Your answer is recorded per video in the project's provenance so you aren't
asked about that video again. View-only SLP 3.0 projects are left untouched
and are not prompted.

## When videos move

A `.slp` project stores paths to its videos. Move the videos, or open the project
on another machine, and those paths stop resolving.

- **File ▸ Replace Videos… ▸ *(video name)***, or **Replace Video** in the
  **Videos** panel, re-points one video at a new file.
- **Locate All Missing** in the **Videos** panel (shown only when videos are
  missing) finds them all at once. You pick one folder (in the desktop app and
  in Chrome / Edge) and the app matches each missing video by file name
  anywhere inside it; in other browsers you pick the files.
- The app also looks for the file before asking you: at the old path, near the
  project, and wherever the old path lands when re-rooted above the project. A
  project written on a cluster as `/mnt/storage/lab/data/run1/a.mp4` and opened
  from `V:\lab\results\run1\a.slp` finds its video at
  `V:\lab\data\run1\a.mp4`, because both paths go through `lab`. How the path
  changed is remembered ([Preferences ▸ Files](preferences.md)), so the next
  project from the same place finds its videos on the first try.

### The Locate window

When the app can't find a video itself, **Locate** (desktop) opens its own
window in place of the system's file dialog. It has four parts.

**The top** names the file, says what the project knows of it (frames, frame
size) and shows the path it was **last seen at**, which you can copy.
**Where the app looked** unfolds the places it already tried and why, each
path shown as far as it exists with the missing part struck through. A path
change remembered on this computer is named there, with **Forget**. Under it
you can **try a path change** by hand: replace the start of the stored path
with a folder here, and the app says whether the file is there.

**Files of that name nearby** lists what a quick search found near the
project, where you located the last video, and where a remembered path change
points, best first. A file whose folders are named as in the project says so.
**Show** opens a file's folder below, **Use** takes it, and **×** takes it off
the list. A video with the same name in another format (`clip.avi` for
`clip.mp4`) is listed too, marked as such; other files of that name, like
`clip.slp` or `clip.png`, are not. When one file stands out it is shown for you
(shown, not chosen). **Search** looks through the folder on screen and
everything under it, for up to 15 seconds.

**The browser** has drives and shares on the left, with the project's folder
and your home folder; a path bar you can click to paste a folder into, written
either way (`C:\data\videos`, `\\nas\share\videos`, with or without quotes);
and list, icon and column views. Files named like the one you're looking for
are marked, and one that matches exactly is selected for you.

**The details pane**, at the right, is about the file selected:

- A **preview**: a video's first frame, or for a `.slp` file a labeled frame
  with its poses, a slider through its frames, and what the file holds
  (labeled frames, instances, videos, skeleton). The file is not opened in the
  project.
- **Is it the right file?** The name, then the video's own length and frame
  size against what the project stores, then its folders. The answer is in
  words: *looks like the same video*, *probably the same*, *can't tell*, or
  *looks like a different video* (another length or frame size, whatever its
  name).
- **Path change**: what choosing the file replaces with what
  (`/mnt/vast/lab` → `V:\lab`), and under the new place the project's other
  missing videos as a tree, each found or not. Two boxes decide whether to
  **also locate the other videos it finds** and whether to **remember it on
  this computer**, so other projects stored under the same place open without
  asking. **Edit** changes either side of it. For a file that looks like a
  different video, neither box is ticked.

The button at the bottom says how many videos choosing the file locates. The
window resizes from any edge or corner, the dividers between its panes drag,
and the details pane hides from the toolbar; all of it is remembered.
**System Dialog…** opens the system's file dialog instead.

It opens in the likeliest folder and says which rule chose it: where a
remembered path change puts the file, else where you located the last one,
else the project's folder. In a browser the app can't list your folders, so
there the browser's own file picker is used.

**Locate All Missing** uses the same window to choose a folder. The details
pane lists the missing videos, and **See what this folder finds** runs the
search before you choose, marking each video found or not.

When a project opens and videos are found through a remembered path change,
the "Auto-resolved" message says so and names the change.

For remote jobs there is a dedicated **path resolution** dialog that maps every
file the job needs onto a path the worker can see — including auto-detecting the
rest of a folder and cascade-filling once it works out the prefix difference. See
[Remote Compute](remote-compute.md).

## Removing videos

The **Videos** panel lists the project's videos; **Remove Video** removes the
selected one. Removing a video removes its labeled frames with it, so if it has
any, the app confirms first.

## Exporting a labeled clip

**File ▸ Export ▸ Labeled Clip (Video)…** (also **View ▸ Render Labeled
Clip…**) renders a video with the pose overlay burned in — for talks, for
figures, or for showing a collaborator what the data actually looks like. You
choose the frame range, which videos to include, and the display settings, with
a live preview before rendering.

- **Preview.** Scroll to zoom, drag to pan, double-click to fit. The buttons
  under it step one frame, jump to the previous/next labeled frame or to the
  clip's start/end, and **Set start**/**Set end** trim the clip at the shown
  frame (keyboard: ←/→, Shift for 10, Page Up/Down, Home/End). Drag the
  dialog's corner to resize it, and the bar under the preview to give the
  preview or the settings more room.
- **Show encoded** runs each frame you stop on through the encoder with the
  current settings and shows what the clip will look like, compression
  artifacts included.
- **Every frame is written** by default. Turn off **Include unlabeled frames
  in range** to write only frames with instances, back to back, as older SLEAP
  did.
- **Scale (%)** sets the output size; the pixel size it gives is shown under
  it. 100% (the source size) is the default.
- **Encoding (H.264)** applies to every clip. The defaults (constant QP 20,
  High profile, a key frame every 2 s) give a clean clip without touching
  anything. The options match ffmpeg's, and the dialog shows the ffmpeg
  options that ask for the same thing:

    | Setting | ffmpeg | What it does |
    |---|---|---|
    | Rate control: **Constant quality** | `-qp` | Every frame gets the same quantizer (0–51). Lower is sharper and larger; 18–23 looks clean |
    | Rate control: **Target bitrate**, VBR or CBR | `-b:v` (CBR: also `-maxrate`, `-bufsize`) | Aim for a bitrate, varying it with the content or holding it constant |
    | **Key frame every (s)** | `-g` (in frames) | Seconds between key frames; 0 makes every frame one |
    | **Profile** | `-profile:v` | High, Main or Baseline. The level is picked from the size, frame rate and bitrate, as ffmpeg does without `-level` |
    | **Encoder** | `h264_videotoolbox`, `libopenh264`, … | Prefer the GPU or the software encoder |
    | **Frame rate** (per clip) | `-r` | Playback rate of the clip |

    Clips are encoded by the browser's or the system's H.264 encoder (the
    same one in the desktop app), not by ffmpeg. That is why there is no
    CRF, no speed presets (`-preset`, `-tune`) and no B-frames, and why the
    output is always 8-bit 4:2:0 (`-pix_fmt yuv420p`). Some encoders can't
    hold a constant QP (the software encoder in Chrome and Edge, for
    example). There **Constant quality** sets the bitrate that QP typically
    needs for the clip's size and frame rate, and the dialog says so. A
    profile the encoder doesn't support can't be picked.
