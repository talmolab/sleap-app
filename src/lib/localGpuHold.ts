/**
 * A GPU hold spanning a whole multi-step local job (training runs one
 * `sleap-nn` per model, then inference; batch inference runs one per video).
 *
 * Each `sleap-nn` call already takes the "Share This Computer" GPU lock in Rust
 * while it runs (`run_python_command`), but between two calls the lock would
 * drop and the sharing worker could start a queued remote job in the gap,
 * leaving the rest of the pipeline refused. Holding it for the whole job
 * closes the gap. Rust refuses the hold (with a readable reason) while the
 * worker runs a remote job, and releases it if the window closes or reloads.
 */
import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "@/platform/index";
import { sleapCmd } from "./sleapPlugin";

export interface LocalGpuHold {
  release(): Promise<void>;
}

const NO_HOLD: LocalGpuHold = { release: async () => {} };

/** Take the hold; throws the reason when this computer is busy with a remote job. */
export async function beginLocalGpuHold(kind: "training" | "inference"): Promise<LocalGpuHold> {
  if (!isTauri) return NO_HOLD;
  let id: number;
  try {
    id = await invoke<number>(sleapCmd("managed_worker_gpu_hold_begin"), { kind });
  } catch (err) {
    // A refusal from Rust (busy with a remote job, lock not writable) arrives
    // as a string: rethrow it, the job must not start. Anything else means
    // the IPC itself isn't there, so no sleap-nn command can run either (and
    // each one still takes the lock in Rust): carry on without the hold.
    if (typeof err === "string") throw new Error(err);
    console.warn("[gpu-hold] unavailable:", err);
    return NO_HOLD;
  }
  let released = false;
  return {
    async release() {
      if (released) return;
      released = true;
      try {
        await invoke(sleapCmd("managed_worker_gpu_hold_end"), { id });
      } catch (err) {
        console.warn("[gpu-hold] release failed:", err);
      }
    },
  };
}
