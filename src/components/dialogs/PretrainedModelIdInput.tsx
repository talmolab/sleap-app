import { useEffect, useState } from "react";
import { Check, AlertTriangle, XCircle, HelpCircle, Loader2 } from "lucide-react";
import { Input } from "@/components/ui/input";
import { checkHubModel, checkLocalModel, parseModelRef, type HubCheck } from "@/lib/hubModelCheck";
import { getPlatform, isTauri } from "@/platform";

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
 * (`org/name`; timm models are `timm/...`) or a local model folder, looked up
 * as the user types so a typo shows before training starts.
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
        onChange={(e) => setText(e.target.value)}
        onBlur={() => {
          const id = text.trim();
          if (id && id !== value) onCommit(id);
        }}
        placeholder="org/name, e.g. facebook/dinov2-small or timm/vit_small_patch16_dinov3.lvd1689m"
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
            <span>{check.message}</span>
          </>
        ) : (
          <span>A HuggingFace id (org/name; timm models are under timm/) or a local model folder.</span>
        )}
      </p>
    </div>
  );
}
