/**
 * Live box-detector metrics in the Training Monitor (#659). sleap-nn's
 * `epoch_end` progress message carries every metric the epoch logged: the
 * detector's loss terms (CenterNet `center/size/offset`, SSD `cls/box`) and,
 * with epoch-end evaluation on, `eval/val/bbox_*` (NaN on epochs without an
 * evaluation). Pure.
 */

/** Keys kept from an epoch's logs for the box charts. */
const BOX_LOG_KEY = /^(train|val)\/(center_loss|size_loss|offset_loss|cls_loss|box_loss)$|^eval\/val\/bbox_(mAP|AP50|AP75|AR|mean_iou|f1|precision|recall)$/;

/** The box metrics among an `epoch_end` message's logs (finite values only), or undefined when there are none. */
export function pickBoxEpochLogs(logs: Record<string, unknown> | null | undefined): Record<string, number> | undefined {
  if (!logs) return undefined;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(logs)) {
    if (BOX_LOG_KEY.test(k) && typeof v === "number" && Number.isFinite(v)) out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export interface BoxSeries {
  label: string;
  key: string;
  x: number[];
  y: number[];
}

/** One series per key present in any epoch, in `keys` order (epochs without the key are skipped). */
function seriesFor(samples: readonly { epoch: number; box?: Record<string, number> }[], keys: [string, string][]): BoxSeries[] {
  const out: BoxSeries[] = [];
  for (const [key, label] of keys) {
    const pts = samples.filter((s) => s.box && typeof s.box[key] === "number");
    if (pts.length > 0) out.push({ key, label, x: pts.map((s) => s.epoch), y: pts.map((s) => s.box![key]) });
  }
  return out;
}

/** Validation box metrics per epoch (the evaluated epochs). */
export function boxEvalSeries(samples: readonly { epoch: number; box?: Record<string, number> }[]): BoxSeries[] {
  return seriesFor(samples, [
    ["eval/val/bbox_mAP", "mAP"],
    ["eval/val/bbox_AP50", "AP50"],
    ["eval/val/bbox_AP75", "AP75"],
    ["eval/val/bbox_mean_iou", "mean IoU"],
  ]);
}

/** The detector's loss terms per epoch (validation, falling back to training). */
export function boxLossSeries(samples: readonly { epoch: number; box?: Record<string, number> }[]): BoxSeries[] {
  const terms: [string, string][] = [];
  for (const t of ["center_loss", "size_loss", "offset_loss", "cls_loss", "box_loss"]) {
    terms.push([`val/${t}`, `val ${t.replace("_loss", "")}`]);
    terms.push([`train/${t}`, `train ${t.replace("_loss", "")}`]);
  }
  return seriesFor(samples, terms);
}
