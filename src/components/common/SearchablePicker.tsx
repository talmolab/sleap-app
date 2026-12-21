/**
 * A searchable picker for lists that can grow long (a project's skeletons,
 * box categories, models...), plus `ChoiceSwitch`, which shows the same
 * choice as a small segmented switch while the list is short and switches to
 * the searchable picker once it reaches `PICKER_MIN_ITEMS`.
 *
 * Generic over the item type: callers say how to read an item's value and
 * label (and, optionally, extra search words and how to draw a row).
 */

import { useMemo, useState, type ReactNode } from "react";
import { Check, ChevronsUpDown } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";

/** Segment classes that make the picked segment stand out (bold, green). */
export const HIGHLIGHTED_SEGMENT_CLASS =
  "data-[state=active]:font-semibold data-[state=active]:text-green-600 dark:data-[state=active]:text-green-400";

/** A list this long or longer gets the searchable picker instead of a segmented switch. */
export const PICKER_MIN_ITEMS = 4;

/** Whether `ChoiceSwitch` shows the searchable picker for this many items. */
export function usesPicker(count: number, minItems: number = PICKER_MIN_ITEMS): boolean {
  return count >= minItems;
}

/**
 * The items matching `query`: every word of the query must appear (in any
 * order, ignoring case) in the item's label or one of its extra search words.
 * An empty query keeps every item. Order is kept.
 */
export function filterPickerItems<T>(
  items: readonly T[],
  query: string,
  getLabel: (item: T) => string,
  getKeywords?: (item: T) => readonly string[],
): T[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...items];
  return items.filter((item) => {
    const haystack = [getLabel(item), ...(getKeywords?.(item) ?? [])].join(" ").toLowerCase();
    return words.every((w) => haystack.includes(w));
  });
}

export interface PickerItemAccessors<T> {
  items: readonly T[];
  /** The item's unique value (what `value` / `onValueChange` carry). */
  getValue: (item: T) => string;
  /** The item's display name, also what the search matches. */
  getLabel: (item: T) => string;
  /** More words the search should match (a model type, a node count...). */
  getKeywords?: (item: T) => readonly string[];
}

export interface SearchablePickerProps<T> extends PickerItemAccessors<T> {
  value: string | null;
  onValueChange: (value: string, item: T) => void;
  /** A row in the open list; defaults to the label. */
  renderItem?: (item: T) => ReactNode;
  /** Trigger text when nothing is picked. */
  placeholder?: string;
  searchPlaceholder?: string;
  /** Shown when the search matches nothing. */
  emptyText?: string;
  disabled?: boolean;
  /** Names the trigger for screen readers ("Skeleton"). */
  ariaLabel?: string;
  className?: string;
  /** The open list's width etc. */
  contentClassName?: string;
  /** `data-testid` of the trigger; the list is `${testId}-list`, rows `${testId}-option-${label}`. */
  testId?: string;
}

/** A button showing the picked item; clicking it opens a searchable list. */
export function SearchablePicker<T>({
  items,
  getValue,
  getLabel,
  getKeywords,
  value,
  onValueChange,
  renderItem,
  placeholder = "Pick one…",
  searchPlaceholder = "Search…",
  emptyText = "No matches.",
  disabled,
  ariaLabel,
  className,
  contentClassName,
  testId,
}: SearchablePickerProps<T>) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const current = items.find((i) => getValue(i) === value) ?? null;
  const shown = useMemo(
    () => filterPickerItems(items, query, getLabel, getKeywords),
    [items, query, getLabel, getKeywords],
  );
  return (
    <Popover
      // Modal so the list scrolls and takes focus inside a dialog too.
      modal
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery("");
      }}
    >
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          role="combobox"
          aria-expanded={open}
          aria-label={ariaLabel}
          disabled={disabled}
          className={cn("h-7 min-w-0 justify-between gap-1 px-2 text-xs font-normal", className)}
          data-testid={testId}
        >
          <span className="truncate">{current ? getLabel(current) : placeholder}</span>
          <ChevronsUpDown className="h-3 w-3 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className={cn("w-64 p-0", contentClassName)}>
        {/* Filtering is ours (filterPickerItems): plain substring words, not cmdk's fuzzy score. */}
        <Command shouldFilter={false} data-testid={testId ? `${testId}-list` : undefined}>
          <CommandInput
            placeholder={searchPlaceholder}
            value={query}
            onValueChange={setQuery}
            className="h-8 text-xs"
          />
          <CommandList className="max-h-64">
            <CommandEmpty className="py-4 text-center text-xs text-muted-foreground">{emptyText}</CommandEmpty>
            <CommandGroup>
              {shown.map((item) => {
                const v = getValue(item);
                return (
                  <CommandItem
                    key={v}
                    value={v}
                    onSelect={() => {
                      onValueChange(v, item);
                      setOpen(false);
                      setQuery("");
                    }}
                    className="text-xs"
                    data-testid={testId ? `${testId}-option-${getLabel(item)}` : undefined}
                  >
                    <Check className={cn("h-3 w-3 shrink-0", v === value ? "opacity-100" : "opacity-0")} />
                    {renderItem ? renderItem(item) : <span className="truncate">{getLabel(item)}</span>}
                  </CommandItem>
                );
              })}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

export interface ChoiceSwitchProps<T> extends PickerItemAccessors<T> {
  value: string;
  onValueChange: (value: string) => void;
  /** Lists this long or longer get the searchable picker. */
  pickerMinItems?: number;
  /** Segmented switch: the list's and each segment's classes. */
  listClassName?: string;
  triggerClassName?: string;
  /**
   * `data-testid` of the segmented switch; the picker's trigger is
   * `${testId}-picker` and its rows `${testId}-picker-option-${label}`.
   */
  testId?: string;
  /** `data-testid` of each segment (segmented switch only). */
  segmentTestId?: (item: T) => string;
  /** Searchable picker props. */
  pickerClassName?: string;
  renderItem?: (item: T) => ReactNode;
  searchPlaceholder?: string;
  emptyText?: string;
  ariaLabel?: string;
  disabled?: boolean;
}

/**
 * One choice from a list: a segmented switch for a few items, the
 * searchable picker from `pickerMinItems` (4) up.
 */
export function ChoiceSwitch<T>({
  items,
  getValue,
  getLabel,
  getKeywords,
  value,
  onValueChange,
  pickerMinItems = PICKER_MIN_ITEMS,
  listClassName,
  triggerClassName,
  testId,
  segmentTestId,
  pickerClassName,
  renderItem,
  searchPlaceholder,
  emptyText,
  ariaLabel,
  disabled,
}: ChoiceSwitchProps<T>) {
  if (usesPicker(items.length, pickerMinItems)) {
    return (
      <SearchablePicker
        items={items}
        getValue={getValue}
        getLabel={getLabel}
        getKeywords={getKeywords}
        value={value}
        onValueChange={(v) => onValueChange(v)}
        renderItem={renderItem}
        searchPlaceholder={searchPlaceholder}
        emptyText={emptyText}
        ariaLabel={ariaLabel}
        disabled={disabled}
        className={pickerClassName}
        testId={testId ? `${testId}-picker` : undefined}
      />
    );
  }
  return (
    <Tabs value={value} onValueChange={onValueChange} data-testid={testId} aria-label={ariaLabel}>
      <TabsList className={cn("h-7", listClassName)}>
        {items.map((item) => (
          <TabsTrigger
            key={getValue(item)}
            value={getValue(item)}
            disabled={disabled}
            className={cn("text-xs h-6 px-3", triggerClassName)}
            data-testid={segmentTestId?.(item)}
          >
            {getLabel(item)}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
}
