/**
 * sleap-rtc signaling and data channel protocol client.
 *
 * Implements the WebSocket signaling protocol and WebRTC data channel
 * message format used by sleap-rtc workers. This allows sleap-app to
 * connect to rooms, discover workers, browse remote filesystems,
 * and submit inference jobs.
 */
import type { JobProject, JobRun } from "@/lib/protocolV1/client";

// ── Protocol constants (match sleap_rtc/protocol.py) ──────────────
export const MSG_SEPARATOR = "::";

// Job messages
export const MSG_JOB_SUBMIT = "JOB_SUBMIT";
export const MSG_JOB_ACCEPTED = "JOB_ACCEPTED";
export const MSG_JOB_REJECTED = "JOB_REJECTED";
export const MSG_JOB_PROGRESS = "JOB_PROGRESS";
export const MSG_JOB_COMPLETE = "JOB_COMPLETE";
export const MSG_JOB_FAILED = "JOB_FAILED";
export const MSG_JOB_CANCEL = "JOB_CANCEL";
export const MSG_JOB_STOP = "JOB_STOP";
export const MSG_CONTROL_COMMAND = "CONTROL_COMMAND";

// Job log messages
export const MSG_JOB_LOG = "JOB_LOG";

// P2P auth messages (Ed25519 challenge-response)
export const MSG_AUTH_CHALLENGE = "AUTH_CHALLENGE";
export const MSG_AUTH_RESPONSE = "AUTH_RESPONSE";
export const MSG_AUTH_SUCCESS = "AUTH_SUCCESS";
export const MSG_AUTH_FAILURE = "AUTH_FAILURE";

// Filesystem messages
export const MSG_FS_GET_MOUNTS = "FS_GET_MOUNTS";
export const MSG_FS_MOUNTS_RESPONSE = "FS_MOUNTS_RESPONSE";
export const MSG_FS_LIST_DIR = "FS_LIST_DIR";
export const MSG_FS_LIST_RESPONSE = "FS_LIST_RESPONSE";
export const MSG_FS_ERROR = "FS_ERROR";

// ── Types ─────────────────────────────────────────────────────────

export interface WorkerInfo {
  peerId: string;
  name: string;
  status: "available" | "busy" | "offline";
  gpu?: {
    model: string;
    memoryMb: number;
    cudaVersion: string;
  };
  mounts: string[];
}

export interface TrackJobSpec {
  type: "track";
  data_path: string;
  model_paths: string[];
  output_path?: string;
  /** Where predictions go when `output_path` isn't set: `<output_dir>/predictions/` (needs worker feature "output_dir"). */
  output_dir?: string;
  batch_size?: number;
  peak_threshold?: number;
  /**
   * The rest of the Inference panel's sleap-nn settings, named like
   * sleap-nn's CLI flags. A worker on sleap-connect `main` drops these (see
   * `lib/remoteInferenceSupport.ts`); one advertising "track_options_v2"
   * applies them.
   */
  max_instances?: number;
  integral_refinement?: "auto" | "dark" | "integral" | "local" | "none";
  integral_patch_size?: number;
  precision?: "32" | "bf16-encoder" | "fp16-encoder" | "bf16" | "fp16";
  upload_batches?: boolean;
  flip_test?: boolean;
  rescore?: boolean;
  /** Box pipelines: sleap-nn's `--bbox_nms_iou` (omitted = the model's default). */
  bbox_nms_iou?: number;
  bbox_vis_beta?: number;
  /** `--rescore_threshold` (with `rescore`). */
  rescore_threshold?: number;
  /** Box pipelines: `--max_height` / `--max_width`. */
  max_height?: number;
  max_width?: number;
  /** Box pipelines: false = `--no-trim_instances` (sleap-nn >= 0.4.0a3). */
  trim_instances?: boolean;
  probpose_threshold?: number;
  chirality_view?: "auto" | "positive" | "negative";
  pose_nms_oks_threshold?: number;
  pose_nms_box_iou?: number;
  slp_version?: "auto" | "v2" | "v3";
  centroid_only?: boolean;
  centroid_output?: "instance" | "centroid";
  n_points?: number;
  max_edge_length_ratio?: number;
  dist_penalty_weight?: number;
  min_line_scores?: number;
  device?: string;
  runtime?: string;
  only_suggested_frames?: boolean;
  frame_filter?: string;
  video_index?: number;
  exclude_user_labeled?: boolean;
  frames?: string;
  path_mappings?: Record<string, string>;
  robust?: number;
  ensure_channels?: "rgb" | "grayscale";
  /**
   * "simple" / "flow" / "kalman" (the classic tracker) or one of sleap-nn's
   * MOT trackers ("sort", "bytetrack", ...). A worker without
   * "track_options_v3" runs the classic tracker for a MOT name.
   */
  tracker?: string;
  /**
   * Classic tracker: its similarity ("oks" | "iou" | "centroids" |
   * "euclidean_dist"). MOT tracker: sleap-nn's `--scoring_method` ("oks" |
   * "iou" | "euclidean_dist"), only when the user chose one (absent = the
   * tracker's preset).
   */
  similarity?: string;
  match?: string;
  track_window?: number;
  max_tracks?: number;
  connect_single_breaks?: boolean;
  min_match_points?: number;
  min_new_track_points?: number;
  scoring_reduction?: string;
  tracking_target_instance_count?: number;
  tracking_pre_cull_to_target?: boolean;
  tracking_pre_cull_iou_threshold?: number;
  tracking_clean_instance_count?: number;
  tracking_clean_iou_threshold?: number;
  use_kalman?: boolean;
  kf_track_features?: string;
  kf_init_frame_count?: number;
  kf_node_indices?: string;
  kf_reset_gap_size?: number;
  of_img_scale?: number;
  of_window_size?: number;
  of_max_levels?: number;
  /*
   * The newer tracker options (worker feature "track_options_v3"), named like
   * sleap-nn's flags; absent = the flag isn't passed. The MOT ones come only
   * with a MOT `tracker`, which then sends none of the classic tracker's
   * fields (`match`, `track_window`, `robust`, `min_match_points`,
   * `min_new_track_points`, `scoring_reduction`, `connect_single_breaks`, the
   * target / cull / clean, flow and Kalman fields): sleap-nn refuses them.
   */
  /** MOT: frames a lost track is kept. */
  track_buffer?: number;
  /** MOT: matches before a new track is confirmed. */
  min_hits?: number;
  track_high_threshold?: number;
  track_low_threshold?: number;
  new_track_threshold?: number;
  min_match_similarity?: number;
  /** Appearance MOT trackers only: a minimum cosine, or "auto". */
  appearance_threshold?: number | "auto";
  /** Identity linking at the end of each video (either family). */
  link_tracklets?: boolean;
  /** Classic tracker's candidate maker. */
  candidates_method?: "fixed_window" | "local_queues";
  /** OKS keypoint spread (OKS similarity only, either family). */
  oks_stddev?: number;
  /** Classic Simple tracker's appearance blend. */
  appearance_weight?: number;
  /** Pixels; with `appearance_weight` on a distance similarity. */
  euclidean_scale?: number;
  filter_overlapping?: boolean;
  filter_overlapping_method?: string;
  filter_overlapping_threshold?: number;
  filter_min_visible_nodes?: number;
  filter_min_visible_node_fraction?: number;
  filter_min_mean_node_score?: number;
  filter_min_instance_score?: number;
  filter_min_centroid_distance?: number;
  /** Which project submitted this job (`projectTag()`) — shows up in the worker's job list/history (sleap-connect #98). */
  project?: JobProject;
  /** Links this job to its siblings in a multi-model training run (sleap-connect `feat/connect-run-id`) — opaque to the worker, round-tripped as-is. */
  run?: JobRun;
}

export interface TrainJobSpec {
  type: "train";
  config_contents: string[];
  model_types: string[];
  /** `labelsSource: "worker-file"` — a path the worker can already read. Omitted when `labels_content` is sent instead (`labelsSource: "window"`). */
  labels_path?: string;
  /**
   * Base64-encoded `.slp` bytes for the training labels — this window's own
   * labels (`labelsSource: "window"`), sent in place of a worker filesystem
   * path (see trainingStore.ts's remote-submission path). Per-video,
   * selectively embedded: a video the worker can see is referenced by its
   * worker path; one it can't is embedded (labeled frames only, never the
   * full video — see remoteLabelsPayload.ts). Exact cross-repo wire contract
   * with sleap-connect's worker materialization — do not rename.
   */
  labels_content?: string | null;
  /**
   * Remote HTTP(S) URL (e.g. SLEAP Share `https://slp.sh/<sc>/labels.slp`)
   * for the worker to download directly into its URL cache instead of sending
   * gigabytes inline via `labels_content`. Requires worker feature `"labels_url"`.
   */
  labels_url?: string;
  /**
   * Optional HTTP headers for fetching `labels_url` (e.g. `Authorization: Bearer ...`
   * for private SLEAP Share datasets). Kept in RAM only on the worker; never persisted.
   */
  labels_url_headers?: Record<string, string>;
  val_labels_path?: string;
  max_epochs?: number;
  batch_size?: number;
  learning_rate?: number;
  run_name?: string;
  path_mappings?: Record<string, string>;
  /** Which project submitted this job (`projectTag()`) — shows up in the worker's job list/history (sleap-connect #98). */
  project?: JobProject;
  /**
   * Labels sent from this window only: the shared folder on the worker to
   * save models (`models/`) and predictions (`predictions/`) in. Needs a
   * worker whose `worker.info.features` includes "output_dir".
   */
  output_dir?: string;
  /** Links this job to its siblings in a multi-model training run (sleap-connect `feat/connect-run-id`) — opaque to the worker, round-tripped as-is. */
  run?: JobRun;
  /**
   * Chained post-train inference, submitted by the WORKER itself once every
   * job sharing this one's `run.id` has completed (sleap-connect PR5w) —
   * built by the launcher wizard (`launcherSpec.ts`'s `buildLauncherTrainSpec`)
   * so inference can run even after the app closes. Each entry becomes a
   * `TrackJobSpec` with `type`/`data_path`/`model_paths`/`project` filled in
   * by the worker (`data_path` = this run's `labels_path`, `model_paths` =
   * every sibling's trained model dir in `run.index` order) — hence the
   * omission here. The resulting job ids land in this job's own result and
   * `job.result` event as `chained_job_ids` (or `chain_error` on a submit
   * failure). Omitted entirely when post-train inference wasn't requested.
   *
   * `trainingStore.ts`'s OWN remote training branch (Training panel, not the
   * launcher) never sets this — it still submits its post-training track job
   * itself, client-orchestrated, once `submitJob` resolves.
   */
  post_inference?: Array<Omit<TrackJobSpec, "type" | "data_path" | "model_paths">>;
}

export type JobSpec = TrackJobSpec | TrainJobSpec;

export interface FileEntry {
  name: string;
  isDir: boolean;
  size?: number;
  /** Last-modified time, Unix seconds. */
  modified?: number;
}

export interface Credentials {
  jwt: string;
  username: string;
  avatarUrl?: string;
  defaultRoom?: string;
  accountKey?: string;
  privateKey?: string; // Ed25519 private key (URL-safe base64, raw 32 bytes)
}

/** A content-addressed result blob ref (protocol v2). */
export interface JobResultBlobRef {
  sha256: string;
  size: number;
  /** Optional SHA-256 hex digest of `",".join(chunk_hashes)` for iroh blob stream verification. */
  chunk_hashes_sha256?: string;
}

export interface JobResult {
  jobId: string;
  success: boolean;
  outputPath?: string;
  error?: string;
  /**
   * The `run.id` `connectStore.submitJob` assigned (or was given via
   * `options.run`) when it submitted this job — lets a caller (e.g.
   * `trainingStore`'s post-training inference) link a follow-up job to the
   * same run without threading its own id through separately.
   */
  runId?: string;
  /**
   * Result blobs a protocol-v1 worker reported on `job.result` (e.g.
   * `resultBlobs.predictions`) — fetch with `connectStore`'s
   * `fetchResultBlob`. `outputPath` above is the desktop-only, local-file
   * concept this replaces for the remote-worker case; empty/undefined
   * until the worker actually registers something (stage 1.10's
   * `talmolab/sleap-connect` side — a worker not running the blob HTTP
   * server, or a training job, never populates this).
   */
  resultBlobs?: Record<string, JobResultBlobRef>;
  /** Train jobs only: worker-side path of the trained model folder (a `model_paths` entry for a track job). */
  modelDir?: string;
  /** Train jobs only: worker-side path of the labels file the job trained on (materialized when sent inline). */
  labelsPath?: string;
}

// ── Message helpers ───────────────────────────────────────────────

/** Build a protocol message from parts: "TYPE::arg1::arg2" */
export function buildMessage(...parts: string[]): string {
  return parts.join(MSG_SEPARATOR);
}

/** Parse a protocol message into [type, ...args] */
export function parseMessage(msg: string): string[] {
  return msg.split(MSG_SEPARATOR);
}

/** Generate a random job ID */
export function generateJobId(): string {
  return `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}
