import { useEffect, useState } from "react";
import { Check, AlertTriangle, XCircle, HelpCircle, Loader2, FolderOpen } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { checkHubModel, checkLocalModel, parseModelRef, type HubCheck } from "@/lib/hubModelCheck";
import { getPlatform, isTauri } from "@/platform";
import { useConnectStore } from "@/stores/connectStore";
import { useAppStore } from "@/stores/appStore";
import { initialRemoteEnabled } from "@/lib/computeDefaults";
import { remoteGatedModelProblem } from "@/lib/remoteVersionGuard";

/** How long typing must pause before the id is looked up. */
export const MODEL_CHECK_DELAY_MS = 600;

const ICONS = {
  ok: <Check className="h-3 w-3 shrink-0 text-emerald-500" aria-hidden />,
  warn: <AlertTriangle className="h-3 w-3 shrink-0 text-amber-500" aria-hidden />,
  error: <XCircle className="h-3 w-3 shrink-0 text-destructive" aria-hidden />,
  unknown: <HelpCircle className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden />,
} as const;

/**
 * The "Other model" box of the Pretrained backbone: a HuggingFace Hub id
 * (`org/name`; timm models are `timm/...`; a pasted huggingface.co link becomes
 * its id) or a local model folder (desktop: Browse), looked up as the user
 * types so a typo shows before training starts.
 */
export function PretrainedModelIdInput({
  value,
  onCommit,
}: {
  value: string;
  onCommit: (id: string) => void;
}) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const [check, setCheck] = useState<HubCheck | null>(null);
  const [checking, setChecking] = useState(false);
  /** The id was read out of a pasted huggingface.co link. */
  const [fromLink, setFromLink] = useState(false);
  // A gated model on a worker that reported no Hugging Face login won't
  // download there. Where training runs by default decides (web: a worker).
  const selectedWorkerId = useConnectStore((s) => s.selectedWorkerId);
  const workerInfo = useConnectStore((s) => (s.selectedWorkerId ? s.workerInfo[s.selectedWorkerId] : undefined));
  const runJobsOn = useAppStore((s) => s.runJobsOn);
  const workerHfProblem =
    check?.status === "warn" && check.gated && initialRemoteEnabled(isTauri, runJobsOn, selectedWorkerId)
      ? remoteGatedModelProblem(workerInfo)
      : null;

  /** Type or paste: a huggingface.co link is replaced by the model id in it. */
  const edit = (next: string) => {
    const ref = parseModelRef(next);
    if (ref.kind === "hub" && ref.fromLink) {
      setText(ref.id);
      setFromLink(true);
    } else {
      setText(next);
      setFromLink(false);
    }
  };

  const browse = async () => {
    const { open } = await import("@/lib/nativeDialog");
    const picked = await open({ directory: true, title: "Select a Saved HuggingFace Model Folder" });
    if (typeof picked !== "string" || !picked) return;
    setText(picked);
    setFromLink(false);
    if (picked !== value) onCommit(picked);
  };

  useEffect(() => {
    const ref = parseModelRef(text);
    if (ref.kind === "invalid") {
      setChecking(false);
      setCheck(text.trim() ? { status: "error", message: ref.reason } : null);
      return;
    }
    const ctl = new AbortController();
    setChecking(true);
    const timer = setTimeout(async () => {
      const result =
        ref.kind === "hub"
          ? await checkHubModel(ref.id, undefined, ctl.signal)
          : await checkLocalModel(ref.path, isTauri ? async (p) => (await getPlatform()).exists(p) : null);
      if (ctl.signal.aborted) return;
      setCheck(result);
      setChecking(false);
    }, MODEL_CHECK_DELAY_MS);
    return () => {
      clearTimeout(timer);
      ctl.abort();
    };
  }, [text]);

  return (
    <div className="space-y-1">
      <Input
        aria-label="HuggingFace model id or local folder"
        aria-invalid={check?.status === "error" || undefined}
        value={text}
        onChange={(e) => edit(e.target.value)}
        onBlur={() => {
          const id = text.trim();
          if (id && id !== value) onCommit(id);
        }}
        placeholder="org/name or a huggingface.co link, e.g. facebook/dinov2-small"
        className="h-8 text-xs font-mono"
      />
      <p
        className="flex items-start gap-1 text-[10px] text-muted-foreground pl-1"
        data-testid="model-id-check"
        data-status={checking ? "checking" : (check?.status ?? "empty")}
        aria-live="polite"
      >
        {checking ? (
          <>
            <Loader2 className="h-3 w-3 shrink-0 animate-spin" aria-hidden />
            <span>Checking HuggingFace…</span>
          </>
        ) : check ? (
          <>
            {ICONS[check.status]}
            <span>{fromLink ? `Took the id from the link. ${check.message}` : check.message}</span>
          </>
        ) : (
          <span>A HuggingFace id or link (org/name; timm models are under timm/), or a local model folder.</span>
        )}
      </p>
      {!checking && workerHfProblem && (
        <p className="flex items-start gap-1 text-[10px] text-amber-700 dark:text-amber-400 pl-1" data-testid="model-id-worker-hf">
          {ICONS.warn}
          <span>{workerHfProblem}</span>
        </p>
      )}
      {isTauri && (
        <Button type="button" variant="outline" size="sm" className="h-7 text-xs gap-1" onClick={() => void browse()}>
          <FolderOpen className="h-3.5 w-3.5" aria-hidden />
          Browse local folder…
        </Button>
      )}
    </div>
  );
}
