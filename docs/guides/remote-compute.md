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

Click **Add Worker** in the **Connect** panel (or the **Connect** window). It opens in its own window. Pick where the worker runs with the tabs at the top: **Remote machine** (desktop app) or **SSH tunnel (localhost)**, for a worker on this computer or reached through an SSH tunnel. Under **Start Worker**, install `uv` if the worker doesn't have it (step 1, with Linux / macOS and Windows tabs), then copy the step 2 command and run it **inside your data folder** on the GPU machine. **Run once** stops when you close the terminal; **Keep running in the background** keeps the worker going after you log out:

```bash
cd /path/to/your/data
uvx --python 3.11 --from "sleap-connect[nn]>=0.1.0a3" --torch-backend auto sleap-connect serve --remote --pair sleap-...
```

The command pins `sleap-connect[nn]>=0.1.0a3` (protocol v2, bundling `sleap-nn 0.4` with backbones and `sleap-io 0.10` for SLP 3.0) and ends in `--remote` (desktop app: reachable from anywhere over iroh) or `--local-only` (this computer or an SSH tunnel; always used in the browser). That single command works on macOS, Linux, Windows PowerShell, and cluster jobs:

- **1-click pairing approval (`--pair sleap-...`):** The command carries SLEAP's one-time pairing code. The worker starts (or reuses an already-running worker on that machine) and dials back to SLEAP. An **Approve pairing request?** card appears in Add Worker showing the worker's name, GPU summary, transport (`iroh (remote)` or `local / SSH`), and short key fingerprint — click **Approve** (or **Decline**) to finish pairing; nothing is auto-accepted without your click. Once you copy the command, SLEAP keeps listening for that code even after you close Add Worker: the request then appears in the corner of the main window, wherever you are in the app. SLEAP's code stays valid for 60 minutes (covering cold PyTorch installs and SLURM queue waits) and stops working once used, when you click **New code**, when you decline the request, or when you close Add Worker without copying it.
- **Automatic folder sharing:** The folder you run the command in (and all of its subfolders) is shared automatically with paired devices without an interactive prompt. Paired devices cannot browse outside shared folders or read the worker's settings folder (`~/.sleap/connect`, formerly `~/.sleap-connect`).
- **Foreground by default:** `serve` runs attached to the terminal until you press Ctrl-C, so closing the terminal stops the worker. That is also what you want inside **SLURM, PBS, LSF, SGE, Run:ai, or Kubernetes** jobs. To keep a worker running after you close the terminal, add `--background` (or `-d`). A background worker stops on its own once its jobs are done (`--until-jobs-done`) unless you pick another policy (`--idle-timeout 4h` or `--persistent`); `--max-lifetime 24h` adds a hard limit on top of either.
- **Checking on or stopping a background worker:** Use the same `uvx` prefix you started it with, so the command runs the same sleap-connect release as the worker:

    ```bash
    uvx --python 3.11 --from "sleap-connect[nn]>=0.1.0a3" --torch-backend auto sleap-connect status
    uvx --python 3.11 --from "sleap-connect[nn]>=0.1.0a3" --torch-backend auto sleap-connect stop
    ```

    A bare `uvx sleap-connect ...` runs the newest *stable* sleap-connect on PyPI instead, which is an older 0.0.x (protocol v1) release that cannot connect to SLEAP 0.2. `serve --stop` is the same as `stop`; `stop --cancel-jobs` cancels running and queued jobs first, and `stop --all` stops every worker on the machine.
- **Parallel multi-node SLURM jobs:** Pass `--ephemeral` (and optionally `--worker-name "GPU Node 1"`) to give each job an isolated runtime directory under `$SLURM_TMPDIR` while inheriting paired devices and shared folders from `~/.sleap/connect/protocol_v1`. You can also pass SLEAP's code via `SLEAP_CONNECT_PAIR=sleap-...` instead of `--pair` on shared multi-user clusters. Ephemeral workers show an **Ephemeral** badge in SLEAP and auto-prune once offline with no unmerged results.
- **Optional persistent install:** If you prefer a permanent `sleap-connect` binary on `PATH`, run `uv tool install --python 3.11 "sleap-connect[nn]>=0.1.0a3" --torch-backend auto`. For an opt-in new-terminal reminder while a worker runs, run `sleap-connect shell-hook install`.

!!! note "Upgrading from SLEAP 0.1.x / `sleap-connect 0.0.x` (protocol v1 → v2)"

    SLEAP 0.2 uses **protocol v2** (`sleap-connect>=0.1.0a3`). Workers running older
    `sleap-connect 0.0.x` (or `sleap-rtc`) releases cannot connect to SLEAP 0.2 —
    stop the old worker, start it again with the `sleap-connect[nn]>=0.1.0a3`
    command above, and re-pair if prompted.

## Sharing this computer (desktop app)

You can also turn the GPU machine running the SLEAP desktop app into a managed worker with no terminal commands:

1. In the **Connect** panel, click **Share this computer…** (or open the **This Computer** tab in the Connect window).
2. If `sleap-connect` is missing or older than `0.1.0a3`, click **Install sleap-connect** (or **Update sleap-connect**) to install `sleap-connect[nn]>=0.1.0a3` automatically.
3. Choose the **folders to share** (paired devices can only read inside these folders) and pick who can reach this machine:
   - **Local / SSH** (default) — loopback `127.0.0.1` only (local or via SSH tunnel).
   - **Local network / VPN** — direct end-to-end encrypted QUIC on your LAN or VPN, with no relay server.
   - **Remote (anywhere)** — direct P2P QUIC when possible, falling back to end-to-end encrypted relay via `us.relay.sleap.ai` / `eu.relay.sleap.ai`.
4. Toggle **Share this computer** on, then click **Copy pairing code** and paste it into **Add Worker** in SLEAP on another device.

- **Keep sharing in the tray:** Enable **Keep sharing in the system tray when closing the window** if you want the managed worker to keep running after closing the main window; you can stop sharing or quit from the tray icon at any time.
- **Automatic GPU lock:** While a remote job is running on this computer, local training and inference are locked so jobs never collide for GPU memory (and vice versa while a local job runs).
- **Safe stop and quit:** Stopping sharing or quitting SLEAP while a remote job is running asks whether to **Cancel running jobs and stop**, **Keep jobs running** (detach cleanly on macOS/Linux), or **Cancel** so work is never accidentally killed.

### Sharing more folders

To share another root folder on a CLI worker, run `uvx --from "sleap-connect>=0.1.0a3" sleap-connect add-folder /path/to/folder` (or `sleap-connect add-folder /path/to/folder` if installed via `uv tool install`). `folders` lists what's shared and `remove-folder` stops sharing one; a running worker picks up changes right away.

### One code, pasted on the other side

Every pairing code starts with `sleap-`, whichever side made it. There are no separate `sleap1...` (worker) and `sleap2...` (SLEAP) codes anymore. You always paste a code on the side that didn't make it:

- **SLEAP's code goes to the worker:** inside the command above. For a worker that is already running and asks for a code, open **Worker already running?** in Add Worker and click **Copy code**.
- **A worker's code goes into SLEAP:** `serve` without `--pair` prints one (valid 5 minutes). In a terminal it also asks *"or paste a code from SLEAP here:"*, so you can go either way; whichever pairs first wins, and the other code stops working. Until a device pairs, the worker prints a fresh code every 5 minutes and the old one stops working; `sleap-connect pair` prints another at any time. Paste it into the box under **Worker already running?** in Add Worker (wrapped lines and extra spaces are tolerated) and click **Pair**.

A code pasted on the wrong side says so, as does an expired or incomplete one. If a worker prints or asks for a `sleap1...` or `sleap2...` code, it is an older sleap-connect release: stop it and start it again with the command from Add Worker.

If you run a second worker on the same computer with `--port`, SLEAP finds it too: it checks ports 9631 to 9640 for local workers.

!!! note "Each device pairs on its own"

    Pairing is per device, not per person. The app keeps its own key on this
    computer (or in this browser), and the worker remembers that key when you
    pair. A second computer, or a different browser, has to be paired separately.

### How the connection runs

| Transport | Where | What it is |
|---|---|---|
| **iroh (direct or relay)** | Desktop app | Connects to remote GPU machines anywhere — direct QUIC when possible, end-to-end encrypted relay via `us.relay.sleap.ai` / `eu.relay.sleap.ai` otherwise. No VPN or port forwarding required. |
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

!!! warning "Upload size and relayed connections"

    - **Direct / local connections:** Embedded frames add up. Above 10 MB the app asks before sending (**Large upload** ▸ **Send anyway**). Above 150 MB it refuses: put the videos where the worker can read them, or locate them on the worker, then try again.
    - **Relayed connections (`us.relay.sleap.ai` / `eu.relay.sleap.ai`):** Relay bandwidth is rate-limited, so bulk transfers over **5 MB** show a relay guard offering faster options — upload to **SLEAP Share (`slp.sh`)** (the worker downloads directly from `slp.sh`), use copies already on the worker, switch to an SSH tunnel (`--local-only`), or proceed slowly for 5–50 MB transfers. Transfers over **50 MB** are blocked over the relay.

### Inference

Remote inference runs on files already on the worker. In the **Inference**
panel, set **Data Path (on worker)** to a `.slp` or video on the worker and add
model folders with **Browse Worker**.

### Worker version requirements

Starting the worker with `sleap-connect[nn]>=0.1.0a3` installs the latest
`0.1.x` pre-release of `sleap-connect` along with `sleap-nn 0.4` and the
pretrained backbones extra (`timm`, `transformers`). If you connect to a worker
running an older environment, the app checks compatibility before starting a
job:

| Feature | Worker requirement |
|---|---|
| **Box Detector** (CenterNet / SSD) & **Top-Down (Box Crops)** training | `sleap-nn >= 0.3.5` |
| **Box Detector** / **Top-Down (Box Crops)** inference (including post-training) | `sleap-nn >= 0.3.5` and `bbox_inference` or `track_options_v2` (`sleap-connect >= 0.1.0a0`) |
| **DETR** (`bbox_detr`), pretrained backbones, **DARK**/**Local** refinement, non-fp32 **Precision**, and **SLP 3.0** output | `sleap-nn >= 0.4.0a0` (plus the `backbones` extra for DETR and pretrained backbones) |
| **SLP 3.0** labels files already on the worker | `sleap-nn >= 0.4.0a5` (an older worker gets an SLP 2.x copy of the labels you upload) |
| **BBox Visibility Beta**, **ProbPose Threshold**, **Chirality View**, and **Pose-NMS** (when non-default) | `sleap-nn >= 0.4.0a2` and a worker advertising `predict_options_v3` |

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
status. **+ Add Worker** opens the same Add Worker screen as the Connect panel.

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
