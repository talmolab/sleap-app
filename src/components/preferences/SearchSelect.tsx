/** A select for long lists (Git branches): the same trigger, with a box to narrow the list. */

import { useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import type { SelectOption } from "@/lib/settings/types";

export function SearchSelect({
  label,
  value,
  options,
  disabled,
  onChange,
}: {
  label: string;
  value: string;
  options: SelectOption[];
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const shown = options.filter((o) => o.label.toLowerCase().includes(q));
  const choose = (v: string) => {
    setOpen(false);
    if (v !== value) onChange(v);
  };

  return (
    <Popover
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        setQuery("");
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          role="combobox"
          aria-expanded={open}
          aria-label={label}
          disabled={disabled}
          className="flex h-8 min-w-[9rem] max-w-[16rem] items-center justify-between gap-2 rounded-md border border-input bg-transparent px-3 text-xs shadow-xs outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-input/30"
        >
          <span className="truncate">{options.find((o) => o.value === value)?.label ?? value}</span>
          <ChevronDown className="h-4 w-4 shrink-0 opacity-50" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 p-1">
        <Input
          autoFocus
          value={query}
          placeholder="Search…"
          aria-label={`Search ${label}`}
          className="mb-1 h-8 text-xs"
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && q && shown.length > 0) choose(shown[0].value);
          }}
        />
        <div className="max-h-64 overflow-y-auto">
          {shown.map((o) => (
            <button
              key={o.value}
              type="button"
              aria-pressed={o.value === value}
              title={o.label}
              onClick={() => choose(o.value)}
              className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none hover:bg-accent focus-visible:bg-accent"
            >
              <Check className={cn("h-3.5 w-3.5 shrink-0", o.value !== value && "invisible")} />
              <span className="truncate">{o.label}</span>
            </button>
          ))}
          {shown.length === 0 && <p className="px-2 py-1.5 text-xs text-muted-foreground">No matches.</p>}
        </div>
      </PopoverContent>
    </Popover>
  );
}
