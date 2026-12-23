# Training

The **Training** panel configures and runs [sleap-nn](https://nn.sleap.ai)
training without leaving the app. Runs go to a local GPU (desktop, see
[Environment setup](../installation.md#environment-setup)) or to a [remote worker](remote-compute.md).

You need at least one user-labeled frame. Label a handful first —
the [Tutorial](../tutorial/index.md) walks the whole loop.

## Model types

| Type | What it does | Use when |
|---|---|---|
| **Single Animal** | One pose per frame, no instance grouping | Exactly one animal per frame |
| **Top-Down** | Finds an anchor point per animal, crops around it, predicts the pose inside the crop | The default for multiple animals |
| **Bottom-Up** | Predicts all parts across the whole image, then groups them into animals | Many animals; needs a fully connected skeleton |
| **Top-Down + ID** | Top-down, plus a learned identity class per animal | Animals are visually distinguishable and you want identity from the model |
| **Bottom-Up + ID** | Bottom-up, plus identity classes | Same, for the bottom-up pipeline |
| **Box Detector** | Predicts a bounding box (with score) around each animal, no poses. Pick **CenterNet**, **SSD**, or **DETR** via preset (`sleap-nn >= 0.3.5`; DETR needs `>= 0.4.0a0` + backbones extra) | Detecting animals as boxes, from drawn boxes or boxes derived from poses/masks |
| **Top-Down (Box Crops)** | Finds a box per animal, then crops and resizes each box for a centered-instance pose model (`sleap-nn >= 0.3.5`) | Multiple animals whose sizes vary across the frame or camera |

Two-stage pipelines (**Top-Down**, **Top-Down + ID**, and **Top-Down (Box
Crops)**) train **two** models, so the panel shows two config slots. The other
types use one.

!!! tip "Pick the anchor part deliberately"

    Top-down crops around the anchor part on every frame, so it must be central
    and almost always visible. `torso` is a good anchor; `tail_tip` is a bad one.
    You can **pick the anchor from the canvas** and **preview the crop** on the
    current frame before committing.

## Configuration

The panel holds the settings you change most. Everything else lives in the
**Full Configuration...** dialog.

### In the panel

- **Model Type & Configs** — the **Model Type**, plus one config slot per model.
  A ★ marks the type recommended for your data; types that need skeleton edges
  are disabled until you add them. Each slot is filled in for you (from your
  most recent trained run when there is one, otherwise a baseline profile), and
  you can browse to a different config
- **Data**
    - **Training Labels** — which project to train on (defaults to the open one)
    - **Validation Labels (optional)** — leave empty for *Same as training
      (auto-split)*
    - **Post-Training Inference Target** — see
      [Post-training inference](#post-training-inference)
- **Hyperparameters** — **Max Epochs**, **Batch Size**, **Rotation
  Augmentation** (Off, ±15°, ±180°, Custom), and **Scale Augmentation**. For
  top-down, **Anchor Part** sits above them, and two-model pipelines get one tab
  per model. Start at 5 epochs for a first end-to-end run, then raise it
- **Remote** (desktop) — send the run to a [remote worker](remote-compute.md)
  instead of the local GPU
- **Estimated Memory Usage** — params, weights, batch images, activations,
  confidence maps, gradients, and image cache, so you find out that a
  configuration won't fit *before* you start the run rather than at epoch 1

### Key ideas

A few terms that come up throughout the configuration:

- **Configs.** A model's settings live in a config file (YAML), shown in its
  slot under **Model Type & Configs**. These settings are *hyperparameters*:
  you choose them before training. The model's *parameters*, its weights, are
  what training learns. The app fills each slot from your last trained run, or
  from a built-in baseline profile. You can also load a legacy TensorFlow SLEAP
  (1.4 and earlier) `training_config.json` file — the app converts its settings
  onto the matching `sleap-nn` baseline profile automatically.
- **Backbone.** The network the model is built on. **UNet** is the default and
  works well for most projects. **ConvNeXt** and **Swin Transformer** can start
  from weights pretrained on ImageNet, but they need color (RGB) input. See sleap-nn's
  [model reference](https://nn.sleap.ai/latest/reference/models/) for details.
- **Input scaling.** Shrinks images before the model sees them: faster and
  lighter on memory, but less precise. The centroid model in a top-down
  pipeline only has to find each animal, so it usually takes scaling well.
- **Crop size** (top-down). The size of the box the second model looks at
  around each animal. On **Auto**, the app takes your largest labeled animal,
  adds room for the rotation and scale augmentation you've set, and rounds up
  to fit the model. One stray point that makes an instance huge also makes
  the crop huge, so check [Instance Size Distribution](instance-size.md)
  before you trust it.
- **Augmentation.** Random rotations, scaling, noise and contrast changes
  applied to your labeled frames during training, so the model doesn't
  memorize the exact images. Match rotation to your camera: **±180°** for
  overhead views, small angles for side views.

!!! info "Hardware"

    Training is supported on NVIDIA GPUs (Linux and Windows) and on Apple
    Silicon Macs. AMD and Intel GPUs and Intel-based Macs aren't tested and may
    fail or run on the CPU. Without a supported GPU, train on a
    [remote worker](remote-compute.md).

### Full Configuration...

**Full Configuration...** opens the **Training Configuration** dialog: a
**Pipeline** tab, plus one tab per model. Use **Search parameters...** to jump to
a field. Edits save as you type; click **Done** to close, or **Reset to profile
defaults…** to start over.

The **Pipeline** tab:

| Section | What's in it |
|---|---|
| **Pipeline Type** | The pipeline, plus pipeline-wide fields such as **Anchor Part** and sigma, and for box pipelines **Box source**, **Box padding (px)**, **Instance crops**, **Crop shape**, and **Crop margin** |
| **Inference Target** | **Post-Training Inference Target**, **Skip user labeled frames**, and **Existing predictions** (Replace, Keep, Clear all) |
| **Pre/Post-proc.** | **Convert Colors** (Auto, RGB, Grayscale), **Max Instances**, **Filter Overlapping Instances** |
| **Performance** | **Data Pipeline** (Stream (no caching), Cache in Memory, Cache to Disk), **Dataloader Workers**, **Accelerator**, **Number of Devices**, **Multi-GPU Strategy**, **GPU Indices** |
| **W&B** | **Enable WandB for logging**, **Offline Mode**, API key, entity, project, and group names |
| **Evaluation** | **Run evaluation during training** (mOKS, mAP, PCK) at a set epoch frequency |
| **Output** | **Run Name**, **Runs Folder**, **Checkpoint**, **Visualization**, and **Export Model** (convert to ONNX or TensorRT when training finishes) |
| **Remote Training** | Pick a [remote worker](remote-compute.md) for the run |

Each model's tab:

| Section | What's in it |
|---|---|
| **Data** | **Validation Fraction**, **Overfit Mode (train=val)**, **Random Seed**, **Use Negative Frames** / **Negative Loss Weight**, **Input Scaling**, and **Crop Size**. Size fixed crops from [Instance Size Distribution](instance-size.md), not from a guess |
| **Augmentation** | **Rotation**, **Scale**, **Uniform Noise**, **Gaussian Noise**, **Contrast**, **Brightness**, **Flip Left/Right**. Usually the cheapest accuracy you can buy on a small labeled set |
| **Optimization** | **Optimizer** (`Adam` / `AdamW`), **Steps per Epoch** / **Min Steps per Epoch**, **Batch Size**, **Epochs**, **Initial Learning Rate**, **LR Scheduler**, **Stop Training on Plateau**, and **Online Mining** for datasets with a few very hard frames |
| **Model** | **Backbone** (UNet, ConvNeXt, Swin Transformer), **Max Stride**, **Filters**, **Filters Rate**, **Middle Block**, sub-head settings (bottom-up **Sigma for Edges** / **PAFs Output Stride**, bottom-up ID **Class Maps Sigma** / **Class Maps Output Stride**, top-down ID **FC Layers** / **FC Units** / **Global Pool**), and more |

### Scratch, fine-tune, or resume

The top of each model's tab picks how the run starts:

| Option | What it does |
|---|---|
| **Train from scratch** | New weights. The default |
| **Fine-tune (start from prior weights)** | Starts from a `.ckpt` or `.h5` checkpoint and trains with your current settings. The **Model** section is locked to match the checkpoint |
| **Resume training (continue from checkpoint)** | Continues an interrupted run from its `.ckpt`. All settings are locked |

Fine-tune and Resume need a checkpoint path; **Start Training** stays disabled
until you set one.

## Checking before you train (desktop)

**Dry run**, next to **Start Training**, checks your setup in seconds before you
commit to a long run. For each model (both, for top-down) it runs
`sleap-nn train --dry-run` with the same config a real run would use, data
pipeline and workers included: all setup, plus one training batch and one
validation batch, on one device. It also checks it can save to the model folder
next to your labels file: it writes the configs and a checkpoint there, then
removes them, so nothing is kept.

- **Passed** — each model shows what the real run would do: labeled frames and
  samples, steps per epoch, max epochs, model size, device, run folder, data
  pipeline and workers, whether the image cache fits in memory, and the write
  check
- **Failed** — the model shows the error that stopped it, with **Copy** for the
  error output. **Show log** has the full output, and **Copy log** copies it.
  If one model fails, the other is still checked
- **Cancel** stops the check and removes what it had written so far
- Change the config afterwards and the result says so; run it again to check
  the new one

Dry runs need a sleap-nn release after 0.3.5. With an older one the result says
so, and training itself still works. Dry runs run on this computer only, not on
a remote worker.

## Running

Click **Start Training** (or **Start Remote Training** with a worker selected).
While it runs:

- Each model gets a **progress row** with its epoch count and loss. Click the row
  to open the **Training Monitor** — live training and validation loss curves,
  plus each epoch's sample predictions when **Visualize Predictions** is on
  (under **Output** ▸ **Visualization**)
- The **log** shows raw `sleap-nn` output — click it, or **Expand**, for the full
  log
- If a run fails, the **error output** shows why without making you dig through
  the log

To end a run early, use the buttons under the panel (also in the Training
Monitor):

- **Stop Early** — stops the current model and keeps its checkpoint. The run
  carries on: the next model of a top-down pair, then post-training inference
- **Cancel** — terminates immediately. Nothing after it runs

When training finishes:

- **View Metrics** — accuracy metrics for the models you just trained
- **Export Model…** (desktop) — convert the trained model to ONNX or TensorRT.
  See [Exporting a model](inference.md#exporting-a-model)
- **Train Again** — clears the finished run so you can start the next round

## Training several targets

A project can label more than one thing to train: several skeletons (a mouse
and a 1-node pellet), or one skeleton next to drawn boxes (a pellet box). Each
is a **target**, and the panel lists them under **Targets to train** (**Skeletons
to train** when there are no drawn boxes). One **Start Training** trains each
ticked target in turn, one run each:

- Each row shows its **Task** and **Approach** (for example *Poses · Top-Down* or
  *Boxes · Box Detector*). **Settings for** picks whose Model Type, Data and
  Hyperparameters the panel shows; each target keeps its own
- Each run trains on a copy of the project with only that target's labels: a
  skeleton's own instances, or the drawn boxes
- The **Boxes** row is a box detector of its own. Under it, **Learns** picks
  which box categories it learns (all of them by default); boxes of the other
  categories are left out of its training. The ignore category is never a class
- Next to a single skeleton, the Boxes row starts unticked, so the project
  trains as one run as before; tick it to train the detector too
- Use the arrows to change the order (not saved)

On this computer, each run then predicts with its own models on its own target
(see [Post-training inference](#post-training-inference)). The project ends up
with one set of predictions: each target's predictions replace only that
target's (a skeleton's poses, or the boxes of the row's categories), so
re-running one target leaves the others' predictions in place. A queue on a
remote worker runs no inference after training; predict with the Inference
panel afterwards.

### Identity for one target

Two ways to tell animals of one target apart:

- **ID model:** pick a Task and Approach with **Identity** on (for example
  *Top-Down + ID*) in that target's settings. It learns each animal's identity
  from its tracks and predicts poses with identities. Each target has its own,
  so a mouse can use an ID model while the pellet doesn't
- **Re-ID model:** tick **Re-ID model** under a skeleton's row. A *↳ Re-ID*
  sub-row appears with its own settings (pick *mouse · Re-ID* under
  **Settings for**). It trains a Re-ID embedding model (an appearance vector per
  animal) on the same labels as its row, right before the row's run. Most
  settings learn from the row's tracked instances; with Positives set to
  augmented views it needs no tracks

On this computer, a row with a Re-ID model then tracks its own predictions by
appearance with that model before they go into the project. This only happens
when the predictions cover frames in a row: **Entire current video**, **All
videos** or **Selected clip**. For other targets, such as suggested frames, the
predictions go in untracked. The tracker keeps at most as many tracks as that
skeleton's labeled animals use in one video. On a remote worker, the Re-ID model
trains but nothing is tracked, because a remote queue predicts nothing after
training.

In the Models window's **Library**, Re-ID and ID models show the target they
were trained for in the **Target** column, like the target's other models.

## Post-training inference

**Post-Training Inference Target** tells the app what to predict on as soon as
training finishes. The predictions are merged into the project automatically
(a remote run shows **Fetch & Load Predictions** instead):

- Nothing (skip inference)
- Suggested frames
- User labeled frames
- Frames with predictions
- Entire current video
- All videos
- Random sample (current video)
- Random sample (all videos)

!!! warning "Set it before you start"

    The field is disabled once training is running. Choosing a target here is
    what turns a finished model straight into frames you can correct.

## After training

- **Predict ▸ Evaluation Metrics for Trained Models…** — accuracy metrics for
  models you've trained, with detailed per-node breakdowns
- **Predict ▸ Set Overlay Models…**, then check **Predict ▸ Visualize Model
  Outputs** (desktop) — draws a model's confidence map over the current frame,
  which is how you diagnose *why* a model is wrong rather than just *that* it is.
  The checkbox stays disabled until you've set overlay models. Single-animal and
  top-down models are supported
- **Predict ▸ Export Labels Package…** — bundle labels and frames for training
  elsewhere

Then go correct the predictions and train again. See
[Inference](inference.md).
