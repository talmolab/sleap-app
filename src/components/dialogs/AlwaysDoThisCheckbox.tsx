/**
 * "Always do this" under a prompt's buttons: when ticked, the button the user
 * clicks next is saved as their default and the prompt stops asking (they
 * can change it back in Preferences). Shared by the legacy-video, SLP 3.0
 * open and drop-onto-project prompts.
 */

import { Checkbox } from "@/components/ui/checkbox";

export function AlwaysDoThisCheckbox({
  id,
  checked,
  onCheckedChange,
  label = "Always do this",
}: {
  /** Unique per dialog. */
  id: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  /** Replaces "Always do this" where only one of the answers can be remembered. */
  label?: string;
}) {
  return (
    <label htmlFor={id} className="mr-auto flex items-center gap-2 text-xs text-muted-foreground">
      <Checkbox id={id} checked={checked} onCheckedChange={(v) => onCheckedChange(v === true)} />
      {label}
    </label>
  );
}
