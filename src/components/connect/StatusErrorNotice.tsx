/**
 * Plain-language notices for a failed `sleap-connect status --json` probe.
 * The CLI's own error (often a box-drawn Typer usage error) goes behind a
 * collapsed "Details" toggle, cleaned up by `cleanCliErrorText`.
 */
import { Download, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cleanCliErrorText, statusErrorKind } from "@/lib/cliErrorText";

interface CliErrorDetailsProps {
  text: string;
  testId?: string;
}

/** Collapsed "Details" toggle with the cleaned-up CLI text. */
export function CliErrorDetails({ text, testId }: CliErrorDetailsProps) {
  const cleaned = cleanCliErrorText(text);
  if (!cleaned) return null;
  return (
    <details data-testid={testId} className="text-[11px] text-muted-foreground">
      <summary className="cursor-pointer select-none hover:text-foreground">Details</summary>
      <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-black/20 p-2 font-mono text-[10px]">
        {cleaned}
      </pre>
    </details>
  );
}

interface ActiveStatusErrorBannerProps {
  statusError: string;
  kind: string | null | undefined;
  updating: boolean;
  onUpdate: () => void;
}

/** Shown while sharing is on but the worker's status can't be read. */
export function ActiveStatusErrorBanner({
  statusError,
  kind,
  updating,
  onUpdate,
}: ActiveStatusErrorBannerProps) {
  const tooOld = statusErrorKind(statusError, kind) === "cli_too_old";
  return (
    <div
      data-testid="share-computer-status-error"
      className="space-y-1.5 rounded-md border border-amber-500/30 bg-amber-500/10 p-2.5 text-[11px] text-amber-200"
    >
      <p>
        {tooOld
          ? "sleap-connect on this computer needs updating."
          : "Couldn't read the worker's status, so job counts may be out of date."}
      </p>
      {tooOld && (
        <Button
          size="sm"
          variant="default"
          className="h-7 text-xs"
          disabled={updating}
          onClick={onUpdate}
        >
          {updating ? (
            <>
              <Loader2 className="h-3 w-3 mr-1.5 animate-spin" />
              Updating sleap-connect…
            </>
          ) : (
            <>
              <Download className="h-3 w-3 mr-1.5" />
              Update sleap-connect
            </>
          )}
        </Button>
      )}
      <CliErrorDetails text={statusError} testId="share-computer-status-error-details" />
    </div>
  );
}
