/**
 * App-wide multi-choice modal (in-WebView React, styled to match SLEAP), driven by
 * {@link useChoiceStore}. Rendered once near the app root; every `choiceDialog({ … })`
 * call surfaces here. Dismissing (Esc / click-outside / ✕) resolves `null` (Cancel).
 *
 * The 3+-option sibling of {@link import("@/components/dialogs/ConfirmDialog").ConfirmDialog}.
 * A `rememberable` request also shows "Always do this" (see `choiceDialogRemember`).
 */

import { useEffect, useRef, useState } from "react";
import { useChoiceStore } from "@/stores/choiceStore";
import { AlwaysDoThisCheckbox } from "./AlwaysDoThisCheckbox";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";

export function ChoiceDialog() {
  const request = useChoiceStore((s) => s.request);
  const respond = useChoiceStore((s) => s.respond);
  // The primary (highlighted) option is the default answer, so it takes focus
  // on open: Enter picks it. Without this, Radix focuses the first button,
  // which made Enter pick a non-default option (e.g. "Shift" in the edit-list
  // prompt, whose default is "Keep as is").
  const primaryRef = useRef<HTMLButtonElement>(null);
  const [always, setAlways] = useState(false);
  useEffect(() => setAlways(false), [request]);

  return (
    <Dialog
      open={request !== null}
      onOpenChange={(open) => {
        if (!open) respond(null); // Esc / outside / ✕ → Cancel
      }}
    >
      <DialogContent
        className="sm:max-w-md"
        onOpenAutoFocus={(e) => {
          if (primaryRef.current) {
            e.preventDefault();
            primaryRef.current.focus();
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{request?.title ?? "Choose an action"}</DialogTitle>
        </DialogHeader>
        {request && (
          <div className="flex flex-col gap-4">
            <p className="text-muted-foreground whitespace-pre-line text-sm">
              {request.message}
            </p>
            <div className="flex flex-wrap items-center justify-end gap-2">
              {request.rememberable && (
                <AlwaysDoThisCheckbox id="choice-always" checked={always} onCheckedChange={setAlways} />
              )}
              {!request.hideCancel && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => respond(null)}
                >
                  {request.cancelLabel ?? "Cancel"}
                </Button>
              )}
              {request.options.map((o) => (
                <Button
                  key={o.key}
                  ref={o.primary ? primaryRef : undefined}
                  variant={o.primary ? "default" : "secondary"}
                  size="sm"
                  onClick={() => respond(o.key, always)}
                >
                  {o.label}
                </Button>
              ))}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
