# Import & Export

The project's native format is `.slp`. Everything else is a conversion, handled
by [sleap-io.js](https://iojs.sleap.ai).

## Opening projects

| Format | How |
|---|---|
| `.slp` | **File ▸ Open Project…**, or drag onto the window |
| `.pkg.slp` | Same — frames come out of the file, no video files needed |
| A SLEAP Share link | **File ▸ Open from SLEAP Share / URL…** — see [SLEAP Share](#sleap-share) |
| A video | **File ▸ Open Video…**, or drag onto the Welcome screen — opens as a new untitled project ([Videos](videos.md#opening-a-video-on-its-own)) |

### Recent projects (desktop)

The desktop app remembers the last 10 projects you opened or saved. Reopen one
from **File ▸ Open Recent**, or from the arrow next to **Open Project** on the
Welcome screen. A project that's already open in another window is brought to
the front instead of opening twice.

**File ▸ Open Recent ▸ Clear Recent Projects** (or **Clear list…** under
**Files & export** in the [Preferences window](preferences.md)) empties the
list. The project files themselves are not touched. Resetting preferences keeps
the list.

## Importing

**File ▸ Import ▸ …**

| Format | Notes |
|---|---|
| **Analysis HDF5** | SLEAP's analysis `.h5` export |
| **NWB dataset** | Neurodata Without Borders, `ndx-pose` |
| **COCO dataset** | COCO keypoint JSON |
| **DeepLabCut dataset** | A single DLC project |
| **Multiple DeepLabCut datasets from folder** | Batch-import a folder of DLC projects at once |

To bring in predictions produced outside the app, open their `.slp` with
**File ▸ Open Project…**, or merge it into the open project with
**File ▸ Merge into Project…**.

## Exporting

**File ▸ Export ▸ …**

| Format | What it's for |
|---|---|
| **JSON** | Plain-text dump of the labels |
| **Analysis CSV** | Tabular per-frame, per-node coordinates — the usual input to downstream analysis |
| **Analysis HDF5** | The same data in SLEAP's analysis `.h5` layout, for the **current video** only |
| **NWB (ndx-pose)** | Sharing and archiving in the NWB ecosystem. Desktop only |
| **Labels Package** | A `.pkg.json` file: the labels plus a list of the project's videos. No image data |
| **Labeled Clip (Video)** | An MP4 with the pose overlay rendered in |

For a portable project that carries its own frames, use the `.pkg.slp` labels
package below instead.

### Labels packages

A **labels package** (`.pkg.slp`) embeds the image data alongside the labels, so
the project opens anywhere without its original videos. Export one with
**Predict ▸ Export Labels Package…** and pick a level:

| Level | Option | Contents |
|---|---|---|
| **Level 1** | User labeled frames | Only frames you labeled by hand |
| **Level 2** | User labeled + suggested frames | Your labeled frames plus suggested frames. The default |
| **Level 3** | All labeled frames | Every labeled frame, including predictions |

Level 1 is the smallest package to send to a collaborator; Level 3 is a full
archive.

The dialog also sets how the frames are stored. **PNG** (the default) is
lossless. **JPEG** is lossy but usually several times smaller; set its quality
from 1 to 100 (default 95). The dialog remembers your last choice, and
**Labels ▸ Extract Clip Labels Package…** offers the same choice. Re-exporting a
package whose frames are already stored as JPEG keeps them as JPEG, even with
PNG chosen.

### Labeled clips

**File ▸ Export ▸ Labeled Clip (Video)…** renders MP4 with the skeleton overlay
burned in. You pick the frame range, which videos to include, and the frame rate,
and preview before rendering. Good for talks, figures, and showing someone what
your data actually looks like. Boxes are drawn in their category colors with the category
names.

## SLEAP Share

[SLEAP Share](https://slp.sh) (`slp.sh`) hosts a project at a short link, so you
can hand a dataset to a collaborator, attach one to a bug report, or send it to
a [remote worker](remote-compute.md) without copying files by hand.

- **File ▸ Upload to SLEAP Share…** uploads the open project and gives you the
  link. Choose what goes up: a `.pkg.slp` with the frames embedded (the same
  frame choices and image formats as a [labels package](#labels-packages)), the
  `.slp` with its video files, or the labels alone.
- **File ▸ Open from SLEAP Share / URL…** opens a SLEAP Share link, its
  six-character shortcode, or a direct link to any `.slp` file.

Anyone can upload without an account, with a size limit and links that expire
after a few days. Signing in raises the limit, keeps uploads longer, and lets
you make an upload **Private** (only you and people you give the link to)
instead of **Unlisted**. The upload dialog shows the current limits.

### SLEAP Share account

Both dialogs have an account card at the top. **Sign in** uses your GitHub
account: SLEAP shows a short code, you enter it on GitHub's page, and the dialog
signs you in. Signed in, **Open from SLEAP Share / URL…** also lists your own
uploads to open with a click. **Sign out** is on the same card.

The sign-in is saved so you stay signed in between sessions:

- **Desktop:** in `sleap-share.json` in your `~/.sleap/app` folder
  (**Preferences ▸ Advanced ▸ Preferences folder** opens it).
- **Browser:** in this browser's storage for the site. Clearing site data signs
  you out.

Resetting preferences doesn't sign you out.

## Interoperability

`.slp` is the same format the [legacy SLEAP GUI](https://docs.sleap.ai) and the
Python [sleap-io](https://io.sleap.ai) library read and write. You can label
here, analyze in Python, and open the same file in the Qt GUI, without converting
anything.

See the [File Formats reference](../reference/formats.md) for the full table.
