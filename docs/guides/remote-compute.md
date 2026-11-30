# Remote Compute

You can run training and inference on a machine that isn't the one you're
labeling on — a lab workstation, a shared GPU box, a cluster node. That way you
can train from a laptop with no Python and no GPU. It works from the desktop app,
and from the browser where the browser allows the connection (see
[How the connection runs](#how-the-connection-runs)).

The machine doing the work is a **worker**: it runs
[SLEAP Connect](https://github.com/talmolab/sleap-connect) and sleap-nn. There is no
account, login, or server in between. You pair the app with a worker once, using
a one-line code, and after that the app connects to it directly.

## Starting and pairing a worker

In the **Connect** panel (or the **Connect** window), choose **Pre-release (0.4)** (for SLP 3.0, `bbox_detr`, DARK refinement, and `sleap-nn 0.4`) or **Stable (0.3)**, then copy the one-liner and run it **inside your data folder** on the GPU machine (requires [`uv`](https://docs.astral.sh/uv/getting-started/installation/)):

```bash
cd /path/to/your/data
uvx --python 3.11 --from "sleap-connect[nn]>=0.1.0a0" --torch-backend auto sleap-connect serve --remote --pair sleap2...
```

The command ends in `--remote` (desktop app: reachable from anywhere over iroh) or `--local-only` (this computer or an SSH tunnel; always used in the browser), depending on how you chose to connect. That single command works on macOS, Linux, Windows PowerShell, and cluster jobs:

- **Automatic pairing (`--pair sleap2...`):** The worker starts (or reuses an already-running worker on that machine) and pairs back to SLEAP automatically — no code to copy back. Invite codes stay valid for 60 minutes (covering cold PyTorch installs and SLURM queue waits) and cancel as soon as claimed or when the setup card closes.
- **Automatic folder sharing:** The folder you run the command in (and all of its subfolders) is shared automatically with paired devices without an interactive prompt. Paired devices cannot browse outside shared folders or read `~/.sleap-connect`.
- **Foreground by default:** `serve` runs attached to the terminal until you press Ctrl-C, so closing the terminal stops the worker. That is also what you want inside **SLURM, PBS, LSF, SGE, Run:ai, or Kubernetes** jobs. To keep a worker running after you close the terminal, add `--background` (or `-d`). A background worker stops on its own once its jobs are done (`--until-jobs-done`) unless you pick another policy (`--idle-timeout 4h` or `--persistent`); `--max-lifetime 24h` adds a hard limit on top of either.
- **Checking on or stopping a background worker:** Use the same `uvx` prefix you started it with, so the command runs the same sleap-connect release as the worker:

    ```bash
    uvx --python 3.11 --from "sleap-connect[nn]>=0.1.0a0" --torch-backend auto sleap-connect status
    uvx --python 3.11 --from "sleap-connect[nn]>=0.1.0a0" --torch-backend auto sleap-connect stop
    ```

    A bare `uvx sleap-connect ...` runs the newest *stable* sleap-connect on PyPI instead, which is an older 0.0.x release than the Pre-release (0.4) worker. `serve --stop` is the same as `stop`; `stop --cancel-jobs` cancels running and queued jobs first, and `stop --all` stops every worker on the machine.
- **Parallel multi-node SLURM jobs:** Pass `--ephemeral` (and optionally `--worker-name "GPU Node 1"`) to give each job an isolated runtime directory under `$SLURM_TMPDIR` while inheriting paired devices and shared folders from `~/.sleap-connect/protocol_v1`. You can also pass the invite via `SLEAP_CONNECT_PAIR=sleap2...` instead of `--pair` on shared multi-user clusters. Ephemeral workers show an **Ephemeral** badge in SLEAP and auto-prune once offline with no unmerged results.
- **Optional persistent install:** If you prefer a permanent `sleap-connect` binary on `PATH`, run `uv tool install --python 3.11 "sleap-connect[nn]>=0.1.0a0" --torch-backend auto`. For an opt-in new-terminal reminder while a worker runs, run `sleap-connect shell-hook install`.

### Sharing more folders

To share another root folder, run `sleap-connect add-folder /path/to/folder` on the worker, through the same `uvx --python 3.11 --from "sleap-connect[nn]>=0.1.0a0" --torch-backend auto` prefix you started it with (or directly, if installed via `uv tool install`). `folders` lists what's shared and `remove-folder` stops sharing one; a running worker picks up changes right away.

### Manual `sleap1` code fallback

If you started a worker without `--pair`, `serve` prints a one-line `sleap1...` code (`sleap-connect pair` generates a fresh one). Expand **Paste a `sleap1` code instead** in the Connect panel, paste it (wrapped lines and extra spaces are tolerated), and click **Pair**.

!!! note "Each device pairs on its own"

    Pairing is per device, not per person. The app keeps its own key on this
    computer (or in this browser), and the worker remembers that key when you
    pair. A second computer, or a different browser, has to be paired separately.

### How the connection runs

| Transport | Where | What it is |
|---|---|---|
| **iroh (direct or relay)** | Desktop app | Connects to remote GPU machines anywhere — direct QUIC when possible, end-to-end encrypted relay otherwise. No VPN or port forwarding required. |
| **WebSocket (`127.0.0.1:9631`)** | Browser and desktop | Reaches a worker on the same computer, or a remote worker forwarded over an SSH tunnel (`ssh -L 9631:127.0.0.1:9631 -L 9632:127.0.0.1:9632 <you>@<worker>` with `serve --local-only`). |

!!! warning "Browser on app.sleap.ai"

    app.sleap.ai is served over HTTPS, so browsers allow plain `ws://` only to
    `127.0.0.1` (this computer or an SSH tunnel) and block `ws://` to remote IP
    addresses. To connect directly to remote GPU machines across networks, use
    the SLEAP desktop app.

Every connection is checked both ways. The worker proves it holds the identity
you paired with, and the app proves it is the device the worker paired. If the
address now answers as a different worker — say the machine was reinstalled or
the IP moved to another box — the app refuses it. The worker's card in the Connect window shows **has a
new identity** with a **Re-pair** button; get a fresh code with `sleap-connect pair`
and paste it there.

### Dropped connections

If the connection drops, the app reconnects on its own with increasing waits and
shows **Reconnecting…** meanwhile. On desktop, if a WebSocket connection stays
down for about 10 seconds and the worker offers iroh, the app switches to iroh,
then moves back to WebSocket once that works again. Jobs keep running on the
worker throughout.

## Running a job

=== "Desktop"

    In the **Training** or **Inference** panel, open the **Remote** section and
    pick the worker under **Backend**. The default is **Local (this machine)**.
    Picking a worker connects to it. The start button becomes **Start Remote
    Training** or **Run Remote Inference**.

=== "Browser"

    Training and inference always run on a worker. Until you're connected, the
    Training panel says **Connect to a worker in the Connect tab to start remote
    training** (the Inference panel says the same for inference). Connect from
    the worker's card in the **Connect** panel.

Everything else — the configuration, progress, live loss curves, the log — works
as it does for a local run.

### Training on your current labels

Under **Data ▸ Training Labels** you choose what the worker trains on:

- **This window** (the default) — sends the labels open in this window,
  **unsaved edits included**. You don't need to save or copy anything first.
- **A file on *worker*** — a `.slp` already on the worker. Pick it with the
  folder button.

With **This window**, the app checks which of your videos the worker can see and
shows **Videos N/M visible on *worker***:

- A video the worker can see is used from the worker's copy.
- A video it can't see has only its **labeled frames** embedded in the upload —
  never the whole video. Before starting, a dialog lists these videos and their
  frame counts.
- **Locate on worker…** next to a hidden video lets you browse the worker for
  its copy. The app remembers that location and applies it to other videos in
  the same folder.

Post-training inference can only run on videos the worker can see. When it
can't see some of them, the summary says so (for example **Training only —
videos not visible**). If you're predicting **Suggested frames**, the dialog
offers to **Also embed** those frames so they can be predicted too.

!!! warning "Upload size"

    Embedded frames add up. Above 10 MB the app asks before sending (**Large
    upload** ▸ **Send anyway**). Above 150 MB it refuses: put the videos where
    the worker can read them, or locate them on the worker, then try again.

### Inference

Remote inference runs on files already on the worker. In the **Inference**
panel, set **Data Path (on worker)** to a `.slp` or video on the worker and add
model folders with **Browse Worker**.

### While it runs

A remote training run starts as a compact card with each model's epoch and loss.
**Watch Live** switches to the full progress view and loss plot. **Open in
Connect** jumps to the job in the Connect window. The job runs on the worker, so
you can close the app; when you're connected and the job finishes, a
notification appears with an **Open** button.

- **Stop Early** ends training and saves a checkpoint.
- **Cancel** terminates immediately.

On desktop, if you reconnect to a worker that still has a job this device
started in an earlier session, the **Remote** section tells you and offers
**Cancel it**.

### Getting predictions back

After remote training, the app submits post-training inference as its own job on
the worker, using the **Post-Training Inference Target** you chose (**Nothing
(skip inference)** skips it). Predictions are not pulled in automatically: click
**Fetch & Load Predictions** in the Training panel to merge them into your
project. For a remote inference run, the Inference panel's button is **Fetch &
Load Results**.

## The Connect window

**Open Connect window** in the Connect panel shows every paired worker and the
jobs on it. Browsing here never changes which worker the Training and Inference
panels use.

### Workers

Each worker card shows a status — **Idle**, **Busy**, or **Offline** (also
**Connecting…** / **Reconnecting…**) — and, once known, its GPU model, memory,
count, CUDA version and sleap-nn version. Filter chips narrow the list by
status. **+ Pair worker** opens the same pairing form as the Connect panel.

### Jobs tab

Lists every job on the selected worker, refreshed every 10 seconds. This
project's jobs come first, marked ★. Jobs from other projects can be watched
but not stopped.
Search by labels file, job ID, run ID, or model.

- **Watch live** (running) or **View** (finished) replays the job from the
  worker's history: loss plot under **Monitor**, output under **Logs**, with
  **Copy** and an **Errors only** filter.
- **Stop** (running) or **Cancel** (queued) ends one of your jobs.
- **Run again** re-opens a failed training run with its configuration.
- **Fetch & Load** on a finished inference job opens **Load predictions**:
  **Merge matching** into the open project, **Open predictions**, or **Download
  .slp**. A job that clearly matches the open project merges right away.
- The trash button (**Remove this run**) clears a finished run from the worker's
  job list. Nothing is deleted from disk: trained models, logs and predictions
  stay on the worker, and your labels and videos aren't touched.

**+ New job** starts a training or inference job on data that already lives on
the worker — no upload from this computer. Choose **Train** or **Inference**,
browse to a `.slp` on the worker, set up the run, then **Add to queue**. Each
worker runs jobs from a queue; a waiting job shows **Queued · #N**. You can keep
adding jobs (**Add another**) and follow jobs on several workers at once.

### Data access tab

- **Folders this worker shares** — the folder the worker was started in, plus
  any added with `sleap-connect add-folder` on the worker. The file browser only
  reaches inside these.
- **Remembered locations** — the local-to-worker folder matches saved when you
  used **Locate on worker…**. **Clear** forgets one.

## Which route should I use?

| Situation | Route |
|---|---|
| Desktop app, local GPU | Local — see [Environment setup](../installation.md#environment-setup) |
| Browser, or no local GPU | Remote worker |
| Big dataset already sitting on the GPU machine | Remote worker — start it from **+ New job** and the data never moves |
| No network, no shared machine | Local (CPU if you must) |
