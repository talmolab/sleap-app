# Inference

Inference runs a trained model over frames and writes predictions back into the
project. Open the **Inference** panel, or **Predict ▸ Inference / Run
Prediction…**.

## Models

Pick the **Pipeline**, then point the panel at your trained model directories:

| Pipeline | Models needed |
|---|---|
| **Top-Down** | Two — centroid and centered-instance |
| **Bottom-Up** | One — confidence maps + PAFs |
| **Single Animal** | One confidence-map model |
| **Top-Down + ID** | Top-down models with identity classification |
| **Bottom-Up + ID** | Bottom-up with identity classification |
| **Box Detector** | One box-detector model (CenterNet, SSD, or DETR) — boxes only, no poses (`sleap-nn >= 0.3.5`; DETR requires `>= 0.4.0a0` + backbones extra) |
| **Top-Down (Box Crops)** | Two — box detector and centered-instance using box-scaled crops (`sleap-nn >= 0.3.5`) |
| **Centroid Only** | One centroid model — one point per animal (`sleap-nn >= 0.3.5`) |

On the desktop app, the most recently trained models in the project's `models/`
folder are picked for you. Click **Add** to choose a directory yourself, or
**Browse Worker** for one on a [remote worker](remote-compute.md).

In projects with **multiple skeletons**, the Inference panel and its **Full
Configuration…** dialog show a tab per skeleton: each skeleton uses its own
matched models (with its pipeline inferred from the model types) and its own
**Peak threshold**, **Max instances**, and **Tracking** settings (including
**Kalman Tracked Nodes**). Bottom-up **PAF Matching** options appear in **Full
Configuration…** when the active skeleton runs a bottom-up pipeline and are
shared across bottom-up skeletons.

### What's in a model folder

Each trained model is a folder, named after its run (for example
`251109_130412.centroid.n=8`). The two files inference needs are:

| File | What it is |
|---|---|
| `training_config.yaml` | The model's settings and architecture |
| `best.ckpt` | The weights from the epoch with the best validation score |

Keep both together when you copy or share a model; neither works alone. The
folder also holds `last.ckpt` (the final epoch, used to
[resume training](training.md#scratch-fine-tune-or-resume)), a
`training_log.csv` of the loss curves, and the predictions and metrics from
evaluation.

Models trained in legacy SLEAP (1.4 and earlier) use `training_config.json`
and `best_model.h5` instead. sleap-nn can run these too (UNet models only), so
add the folder the same way.

## What to predict on

**Inference Target**:

- Custom range
- Entire current video
- All videos
- Current frame
- Random sample (current video)
- Random sample (all videos)
- Suggested frames
- User labeled frames
- Frames with predictions

**Exclude user-labeled frames** keeps the model off the frames you already did by
hand.

Predicting on **suggested frames** right after a first training run is the
fastest way to get correctable predictions in front of you.

## Handling existing predictions

**Existing predictions** decides what happens to predictions already in the
project:

| Option | Effect |
|---|---|
| **Replace** (default) | Replace predictions on re-inferred frames; your labels are kept |
| **Keep** | Add new predictions on top of existing ones (may duplicate) |
| **Clear all** | Remove all existing predictions first, then add the new ones |

**Replace** is almost always what you want.

## Inference settings

- **Batch size**
- **Device** (desktop) — **Auto** (the default), **CUDA (GPU)**, **CPU**, or
  **MPS (Apple Silicon)**
- **Runtime** (desktop) — **Auto** (the default) lets `sleap-nn` choose.
  **ONNX** and **TensorRT** apply only when the model is an
  [exported model](#exporting-a-model) directory; they're ignored for regular
  checkpoints. **TensorRT** is only listed on machines with an NVIDIA (CUDA) GPU
- **Peak threshold** — minimum confidence for a detected point
- **Max instances** — cap per frame, or check **No limit**

### Advanced (Full Configuration…)

Click **Full Configuration…** at the bottom of the Inference panel for
additional decoding, precision, and model-specific options:

- **Integral Refinement** — sub-pixel peak refinement (**Auto**, **DARK**,
  **Integral**, **Local**, or **None**; DARK and Local require
  `sleap-nn >= 0.4.0a0`)
- **Precision** — forward-pass autocast precision on CUDA GPUs (**32 (fp32)**,
  **bf16-encoder**, **bf16**, or **fp16**; non-fp32 requires
  `sleap-nn >= 0.4.0a0`)
- **Upload Batches to GPU** — copy batches to CUDA before resizing and cropping
- **Flip Test** — top-down test-time augmentation averaging horizontally
  mirrored crops using skeleton symmetries
- **Rescore Instances** — multiply stage-1 scores by mean visible keypoint score
- **BBox NMS IoU** — class-wise IoU NMS threshold for box detectors
- **BBox Visibility Beta** (`sleap-nn >= 0.4.0a2`) — visibility rescoring
  exponent for keypoint DETR detectors (`mean(kpt_vis) ** beta` before
  thresholding and NMS; leave at `0` to disable)
- **ProbPose Threshold** (`sleap-nn >= 0.4.0a2`) — minimum ProbPose in-crop
  probability to retain predicted keypoints (leave at `0` to disable)
- **Chirality View** (`sleap-nn >= 0.4.0a2`) — handedness prior for
  view-factored chirality pose models (**Auto (predicted)**, **Positive**, or
  **Negative**)
- **Output SLP Format** — **Auto**, **SLP 2.x (v2)**, or **SLP 3.0 (v3)**
  (`v3` requires `sleap-nn >= 0.4.0a0`)
- **PAF Matching** (bottom-up pipelines) — **Sample Points**, **Max Edge
  Ratio**, **Distance Penalty**, and **Min Line Scores**

## Post-processing

Filters that clean up predictions before they land in the project:

- **Filter overlapping instances**, with a **Method** (IoU or OKS) and
  **Threshold**
- **Pose-NMS OKS threshold** and **Pose-NMS box IoU** (`sleap-nn >= 0.4.0a2`) —
  stage-2 Pose-OKS duplicate NMS for top-down inference (leave OKS threshold
  empty / **Off** to disable; **Pose-NMS box IoU** defaults to `0.6` for
  unconditional duplicate suppression when Pose-NMS is enabled)
- **Min visible nodes** / **Min visible node fraction**
- **Min mean node score**, **Min instance score**
- **Min centroid distance**

These are much cheaper than deleting bad instances by hand afterwards.

!!! note "`sleap-nn >= 0.4.0a2` inference options"

    **BBox Visibility Beta**, **ProbPose Threshold**, **Chirality View**,
    **Pose-NMS OKS threshold**, and **Pose-NMS box IoU** are only forwarded when
    changed from their defaults, so older `sleap-nn` installs and workers keep
    working unchanged. When any of these five options is non-default, local runs
    require `sleap-nn >= 0.4.0a2` and remote runs require `sleap-nn >= 0.4.0a2`
    on a `sleap-connect` worker advertising `predict_options_v3`.

## Tracking

Check **Enable tracking** to assign identities across frames as part of the same
run.

### How tracking works

Pose estimation finds the animals on each frame on its own. Tracking then links
them across frames: for each frame, it compares every new instance with
**candidates** from the frames before, and either adds it to the best-matching
track or starts a new one. Each frame's identities follow from the frame
before, which is why one mistake can carry on for the rest of the video
([Common tracking mistakes](tracks.md#common-tracking-mistakes)).

Tracking is a separate step from pose estimation, so you can redo it without
predicting again: check **Track only** at the top of the panel. It re-tracks the
instances already in the project, which makes it cheap to try different
settings.

### Settings

**Method** decides where candidates come from:

| Method | How it matches | Use it for |
|---|---|---|
| **Simple** | Compares instances with recent ones by similarity alone | Most videos; the place to start |
| **Optical Flow** | Shifts the recent instances along the motion in the image first | Fast-moving animals |
| **Kalman Filter** | Predicts each track's next position from its own velocity | A known, fixed number of animals that cross or hide behind each other |

**Similarity** decides how "close" two instances are:

| Similarity | Compares | Use it when |
|---|---|---|
| **OKS** (default) | Every keypoint, scaled by the animal's size | Most cases |
| **IoU** | Bounding-box overlap | Animals usually stay apart |
| **Centroid dist.** | Distance between centers | Matching by position alone, ignoring pose |
| **Euclidean dist.** | Distance between keypoints | A simple, fast alternative to OKS |

**Matching** pairs instances with tracks: **Hungarian** finds the best overall
assignment, while **Greedy** takes the best match for each instance in turn: it's
faster, but may not find the best overall assignment.

**Window size** is how many past frames supply candidates. A larger window
bridges longer gaps but runs slower.

**Max tracks** caps the number of identities. Set it to the number of animals
when you know it: the tracker then keeps a separate history for each track,
which holds up better through occlusions, and never starts more tracks than
that.

Under **Advanced**:

- **Connect single-frame breaks** (with Max tracks set) joins a track that ends
  to one that starts on the next frame, when exactly one of each happens. This
  fixes brief detection dropouts.
- **Robust (quantile)** makes the similarity score tolerant of a few bad
  keypoints; 0.95 is a good start. At 1 it uses the plain maximum.
- **Min match points** and **Min new-track points** set how many keypoints an
  instance needs to be matched, or to start a new track.
- **Scoring reduction** decides how several similarity scores are combined:
  **Mean**, **Max**, or the robust quantile.
- **Target instance count**, **Pre-cull to target** and **Clean-up instance
  count** drop extra detections above a per-frame count, before or after
  tracking, each with its own IoU threshold.
- **Candidates** picks where candidates come from: **Fixed window** (the last
  **Window size** frames) or **Local queues** (the last **Window size**
  instances of each track, which holds up better through breaks). **Auto** uses
  Local queues when **Max tracks** is set, and Fixed window otherwise.
- **OKS stddev** (with OKS similarity) sets how much each keypoint may move and
  still count as close. Leave it empty for sleap-nn's default (0.025). It must
  be above 0.
- **Appearance weight** (Simple only) mixes appearance into the similarity: 0
  is position only, 1 is appearance only. It needs re-ID vectors from an
  embedding model on the instances, so it only works with **Track only** on
  predictions that carry them. With **Centroid dist.** or **Euclidean dist.**
  it also needs a **Euclidean scale**: roughly how many pixels (1 or more) an
  animal moves between frames.

**Identity linking** runs once at the end of each video, after either kind of
tracker. It re-joins tracks broken by gaps or occlusions (by appearance where
re-ID vectors allow, by position otherwise) and fixes identities swapped where
animals cross. With **Max tracks** set, it keeps at most that many tracks per
video.

With **Optical Flow**: **Image scale** (lower is faster but less precise),
**Flow window size** (larger handles faster motion but is slower), and
**Pyramid levels** (more handle larger movements).

With **Kalman Filter**: **Track features** (**Centroid**, the default and most
stable, or **Keypoints**), **Init frame count** (frames tracked normally before
the motion model starts), **Reset gap size** (missed frames before a track's
model resets), and **Tracked nodes** to use only a stable subset, such as the
spine.

### MOT trackers

Below the three methods above, **Method** also lists the MOT trackers from
multi-object tracking research. Each predicts every track's motion and matches
detections to the predictions; they need `sleap-nn >= 0.3.5`.

| Tracker | Matches by | Use it for |
|---|---|---|
| **SORT** | Motion and box overlap | The simplest and fastest |
| **ByteTrack** | Same, plus a second pass for low-score detections | Detections that flicker or overlap |
| **OC-SORT** | Motion, corrected after occlusions | Non-linear motion, animals that disappear briefly |
| **DeepSORT**, **StrongSORT**, **BoT-SORT**, **Deep OC-SORT** | Motion and appearance | Look-alike positions told apart by appearance |

The last four need re-ID vectors from an embedding model on every detection.
Pose models don't produce them, so these trackers only work with **Track only**
on predictions that already carry them.

A MOT tracker doesn't use **Matching**, **Window size**, or the classic
**Advanced** options, so the panel hides them. Its **Max tracks** is the known
number of animals: setting it also turns on **Identity linking**. Its own
settings, under **Advanced** (in **Full Configuration…**, under **MOT
Tracker**), are each left empty to use the tracker's preset, shown in grey:

- **Track buffer**: frames a lost track is kept for matching again.
- **Min hits**: matches before a new track is confirmed.
- **High** / **Low score threshold**: detections above the high threshold are
  matched first; those at or below the low threshold are ignored.
- **New-track threshold**: the score a detection needs to start a track.
- **Min match similarity**: how similar a detection must be to a track to match.
- **Appearance threshold** (appearance trackers): how similar two animals must
  look for appearance to support a match. Empty is **Auto**, set per video.
- **OKS stddev** (with **OKS** similarity): as for the classic tracker, but
  kept separately, since the MOT trackers' default is larger (0.1).

**Similarity** for a MOT tracker is **Preset** (box overlap, or center distance
for a 1-node skeleton), **OKS**, **IoU** or **Centroid dist.**

On a Connect worker, these trackers and settings need a worker that advertises
`track_options_v3` in its info. Such a worker applies the MOT trackers with their
settings, **Identity linking**, **Candidates**, **OKS stddev**, **Appearance
weight** and **Euclidean scale**, and the panel checks them before the run as it
does on this computer (and against the worker's `sleap-nn` version, when the
worker reports it). Any other worker, including one that applies the rest of the
panel's settings, runs the classic **Simple** tracker in place of a MOT tracker
and ignores these settings. The panel lists them under what that worker won't
apply.

### Starting points

| Situation | Try |
|---|---|
| Most videos | **Simple**, **OKS**, **Hungarian**, with **Max tracks** set to the number of animals |
| Fast-moving animals | **Optical Flow**, with a smaller **Image scale** if it's slow |
| Crowded scenes | A larger **Window size**, plus **Max tracks** |
| A fixed number of animals that cross often | **Kalman Filter** |

### When tracking goes wrong

- **Fix the poses first.** Tracking can only link what pose estimation finds:
  missed or jumpy predictions cause most tracking errors. Label more of the
  frames where detection fails, and retrain.
- Set **Max tracks** if you know how many animals there are.
- Try another **Method** or **Similarity**, or a larger **Window size**, with
  **Track only** so you don't have to predict again.

See [Tracks](tracks.md) for correcting what tracking gets wrong.

## Monitoring and results

Click **Run Inference** (or **Run Remote Inference** with a worker selected). The
panel shows progress, an inference log (click for the full terminal), and
errors; **Cancel** stops a run. When a run finishes, **Load Results** brings the
predictions into the open project (for a remote run, **Fetch & Load Results**).

To bring in predictions produced elsewhere, open the `.slp` with
**File ▸ Open Project…**, or merge it into the current project with
**File ▸ Merge into Project…**.

## Evaluating box predictions

**Predict ▸ Evaluate Box Predictions…** (desktop) scores a file of predicted
boxes against your labeled boxes, the way sleap-nn scores a box detector: AP and
AR over IoU 0.50–0.95, and precision, recall and TP / FP / FN at IoU 0.50 and the
score threshold with the best F1. Predictions default to the newest file in the
project's `predictions/` folder; pick the detector's own **Box source** and
**Box padding** so the ground truth is boxed the way it was trained.

When the boxes have two or more categories, the results also break down by
category:

- A table lists each category (with its color): ground-truth and predicted
  boxes, TP / FP / FN, precision, recall and mAP, then an **All** row.
- Boxes match only boxes of their own category. A box predicted in the wrong
  category is a false positive for that category, and the box it covers stays a
  miss in its true category.
- A category's TP / FP / FN, precision and recall are counted at the overall
  score threshold, so the categories add up to **All**.
- **All** is sleap-nn's overall, as before: its mAP is the *mean over
  categories*, while its precision and recall *pool* every category's boxes.
- Pick a category (in the menu, or click its row) to show only its numbers and
  curves in the rest of the window; **All categories** brings back the overall.
- The ignore-region category gets no row. sleap-nn eval still scores ignore
  boxes as a class of their own, so **All** counts them, and the window says so.

Boxes with no category, or with one category, are scored as before, with no
table.

## Exporting a model

Exporting converts a trained model to a faster runtime. It's desktop-only. Open
it from **Predict ▸ Export Model to ONNX/TensorRT…**, or from **Export Model…**
in the Training panel after a run finishes.

- **Format** — **ONNX**, **TensorRT**, or **Both**. TensorRT needs an NVIDIA GPU
- **Precision** (TensorRT) — fp16, fp32, or tf32

Export needs `sleap-nn`'s ONNX/TensorRT support. Install it from the
[Environment](../installation.md#environment-setup) panel: under **Extras**,
check **ONNX** (and **TensorRT**, on Linux/Windows with an NVIDIA GPU), then click
**Apply**. That reinstalls `sleap-nn` with those extras. If support is missing
when you export, the export dialog offers **Install support & retry**.

To export automatically when a local training run finishes, set **Export Model** under
**Output** in the training **Full Configuration...** dialog.
