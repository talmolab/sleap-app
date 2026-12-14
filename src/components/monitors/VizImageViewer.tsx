import { useState, useEffect, useRef } from "react";
import type { ModelProgress } from "@/stores/trainingStore";
import { getPlatform } from "@/platform";
import { vizPngPath } from "./VizViewer";
import { Button } from "@/components/ui/button";
import { ExternalLink } from "lucide-react";

/**
 * Validation/Training visualization panel for the Loss Viewer modal
 * (PyQt LossViewer viz side-panel parity).
 *
 * sleap-nn writes per-epoch PNGs to `<runDir>/viz/validation.{epoch:04d}.png`
 * and `train.{epoch:04d}.png` (epoch 0-based) at the end of each epoch. The
 * images only exist live DURING training (keep_viz is off, so sleap-nn deletes
 * them afterward) — so the panel must handle "file not found" gracefully for
 * early epochs and after training finishes. sleap-nn reports an epoch's end
 * before it writes that epoch's image, so a missing image is read again a
 * second later, and the previous epoch's image stays up meanwhile.
 *
 * Reads PNG bytes via the platform FS wrapper and renders a Blob URL (the asset
 * protocol is disabled, so convertFileSrc is not used). The web platform's
 * readFile throws, which the catch handles → placeholder.
 */
/** Reads of an epoch's image, a second apart, before giving up on it. */
export const VIZ_READ_ATTEMPTS = 30;
const VIZ_RETRY_MS = 1000;

/** `onPopOut`: show a Pop out button in the header, for these images. */
export function VizImageViewer({ model, onPopOut }: { model: ModelProgress; onPopOut?: () => void }) {
  const [kind, setKind] = useState<"validation" | "train">("validation");
  const [url, setUrl] = useState<string | null>(null);
  const objUrlRef = useRef<string | null>(null);

  const latestEpoch =
    model.epochSamples.length > 0
      ? model.epochSamples[model.epochSamples.length - 1].epoch
      : null;
  const runDir = model.runDir;

  // What the shown image belongs to: a new epoch keeps it until its own image
  // arrives, but a different run or Validation/Training choice doesn't.
  const shownForRef = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const revoke = () => {
      if (objUrlRef.current) {
        URL.revokeObjectURL(objUrlRef.current);
        objUrlRef.current = null;
      }
    };
    const shownFor = `${runDir}|${kind}`;
    if (shownForRef.current !== shownFor) {
      revoke();
      setUrl(null);
      shownForRef.current = null;
    }
    if (!runDir || latestEpoch == null) {
      revoke();
      setUrl(null);
      return;
    }
    const path = vizPngPath(runDir, kind, latestEpoch);
    // sleap-nn reports the epoch's end before it writes that epoch's image,
    // so the first read usually misses: try again until it's there.
    let attempt = 0;
    const load = async () => {
      try {
        const platform = await getPlatform();
        const bytes = await platform.readFile(path); // Uint8Array
        if (cancelled) return;
        const blob = new Blob([bytes as BlobPart], { type: "image/png" });
        const u = URL.createObjectURL(blob);
        revoke();
        objUrlRef.current = u;
        shownForRef.current = shownFor;
        setUrl(u);
      } catch {
        if (cancelled) return;
        // Keep showing the previous epoch's image meanwhile.
        if (++attempt < VIZ_READ_ATTEMPTS) timer = setTimeout(load, VIZ_RETRY_MS);
      }
    };
    void load();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [runDir, latestEpoch, kind]);

  useEffect(
    () => () => {
      if (objUrlRef.current) URL.revokeObjectURL(objUrlRef.current);
    },
    [],
  );

  if (!runDir) return null; // remote / no local viz dir

  return (
    <div className="space-y-1">
      <div className="flex items-center gap-2 text-[11px]">
        <span className="text-muted-foreground">Visualization:</span>
        <select
          className="bg-transparent border border-muted-foreground/30 rounded px-1 py-0.5 text-[10px]"
          value={kind}
          onChange={(e) => setKind(e.target.value as "validation" | "train")}
        >
          <option value="validation">Validation</option>
          <option value="train">Training</option>
        </select>
        {onPopOut && (
          <Button
            variant="ghost"
            size="sm"
            className="ml-auto h-6 px-1.5 text-[10px]"
            title="Open the visualization in a separate, resizable window (zoom + epoch scrubber)"
            onClick={onPopOut}
          >
            <ExternalLink className="h-3 w-3 mr-1" /> Pop out
          </Button>
        )}
      </div>
      <div
        className="flex items-center justify-center rounded border border-muted-foreground/20 bg-black/20"
        style={{ height: 200 }}
      >
        {url ? (
          <img
            src={url}
            alt={`${kind} visualization`}
            className="max-h-[196px] max-w-full object-contain"
          />
        ) : (
          <span className="text-[10px] text-muted-foreground">
            {latestEpoch == null
              ? "Waiting for first epoch…"
              : "No visualization available"}
          </span>
        )}
      </div>
    </div>
  );
}
