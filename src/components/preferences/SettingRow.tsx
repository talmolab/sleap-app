/**
 * One setting in the Preferences window: name, one-line description, its
 * control, and — on demand — details (default, other places to change it,
 * when it takes effect, where it's saved, docs link).
 *
 * Every change goes through `usePreferencesStore.applySetting`, which
 * validates, writes, confirms the save and records it for undo. A setting
 * with `confirm` shows the consequence inline and changes nothing until the
 * user confirms. Typed values (numbers, names) are kept as a draft and saved
 * on Enter or when the field loses focus; an invalid one is shown with the
 * reason and never saved. A slider shows its effect while it's dragged and is
 * saved, as one change, when it's let go.
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ChevronDown, ExternalLink, RotateCcw } from "lucide-react";
import { Switch } from "@/components/ui/switch";
import { Slider } from "@/components/ui/slider";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { isTauri } from "@/lib/platform";
import { openExternal } from "@/lib/openExternal";
import { settingDocsUrl } from "@/lib/settings/docs";
import { formatValue, isAvailable, valuesEqual } from "@/lib/settings/registry";
import { isValueSetting, type ApplyKind, type SelectOption, type SettingDef, type ValueSetting } from "@/lib/settings/types";
import { savedValue, usePreferencesStore } from "@/stores/preferencesStore";
import { SearchSelect } from "./SearchSelect";

export const APPLY_BADGE: Record<Exclude<ApplyKind, "live">, string> = {
  restart: "After restart",
  nextRun: "Next run",
  newProjects: "From now on",
  nextUpdateCheck: "Next update check",
};

export const APPLY_TEXT: Record<ApplyKind, string> = {
  live: "Right away.",
  restart: "After SLEAP restarts.",
  nextRun: "From the next run. Jobs already running keep their settings.",
  newProjects: "For what you open or create from now on. Open work keeps its settings.",
  nextUpdateCheck: "At the next update check.",
};

const NOOP_SUBSCRIBE = () => () => {};
const NOOP_GET = () => undefined;

/** The setting's current value, re-rendering when its store changes. */
function useSettingValue(def: SettingDef): unknown {
  return useSyncExternalStore(def.subscribe ?? NOOP_SUBSCRIBE, def.get ?? NOOP_GET);
}

function savedWhere(def: SettingDef): string {
  if (def.savedIn === "keychain") return "In the system keychain.";
  if (def.savedIn === "notSaved") return "Only until SLEAP closes.";
  return isTauri ? "On this computer." : "In this browser. Clearing site data resets it.";
}

/**
 * A slider: shows its value while dragged, and saves it once, when let go. A
 * drag that ends any other way (the window loses focus, the system takes the
 * pointer, the row goes away) puts the old value back.
 */
function SettingSlider({
  def,
  control: c,
  value,
  disabled,
  onChange,
}: {
  def: ValueSetting;
  control: Extract<ValueSetting["control"], { kind: "slider" }>;
  value: number;
  disabled: boolean;
  onChange: (v: unknown) => void;
}) {
  const previewSetting = usePreferencesStore((s) => s.previewSetting);
  const cancelPreview = usePreferencesStore((s) => s.cancelPreview);
  const dragging = useRef(false);
  const round = (v: number) => ((c.step ?? 1) < 1 ? Math.round(v * 100) / 100 : v);

  // After a release there is no preview left to cancel: `onChange` took it.
  const endDrag = useCallback(() => {
    dragging.current = false;
    cancelPreview(def.id);
  }, [cancelPreview, def.id]);
  useEffect(() => {
    window.addEventListener("blur", endDrag);
    return () => {
      window.removeEventListener("blur", endDrag);
      endDrag();
    };
  }, [endDrag]);

  return (
    <div className="flex w-56 items-center gap-3">
      <Slider
        aria-label={def.label}
        min={c.min}
        max={c.max}
        step={c.step ?? 1}
        disabled={disabled}
        value={[value]}
        onPointerDown={() => {
          dragging.current = true;
        }}
        onPointerCancel={endDrag}
        onLostPointerCapture={endDrag}
        // Arrow keys go straight to onValueCommit.
        onValueChange={([v]) => {
          if (dragging.current) previewSetting(def.id, round(v));
        }}
        onValueCommit={([v]) => onChange(round(v))}
      />
      <span className="w-16 shrink-0 text-right text-xs tabular-nums">{formatValue(def, value)}</span>
    </div>
  );
}

/** How many of a palette's colors an option's strip shows. */
const MAX_SWATCHES = 10;

/** An option's colors: separate blocks, or one continuous gradient. */
function OptionSwatches({ option: o }: { option: SelectOption }) {
  const colors = o.swatches ?? [];
  if (colors.length === 0) return null;
  if (o.gradient) {
    return (
      <span
        aria-hidden
        className="h-3 w-20 shrink-0 rounded-sm"
        style={{ background: `linear-gradient(to right, ${colors.join(", ")})` }}
      />
    );
  }
  return (
    <span aria-hidden className="flex h-3 w-20 shrink-0 overflow-hidden rounded-sm">
      {colors.slice(0, MAX_SWATCHES).map((c, i) => (
        <span key={i} className="h-full w-2 shrink-0" style={{ backgroundColor: c }} />
      ))}
    </span>
  );
}

/**
 * An option's row in a select: swatches, label and hint. The chosen option is
 * copied into the trigger, where the hint is hidden to keep it short.
 */
function OptionContent({ option: o }: { option: SelectOption }) {
  return (
    <>
      <OptionSwatches option={o} />
      <span>{o.label}</span>
      {o.hint && (
        <span className="text-muted-foreground in-data-[slot=select-trigger]:hidden">{o.hint}</span>
      )}
    </>
  );
}

/** Options in runs of the same `group`, in their order. */
function groupOptions(options: SelectOption[]): { group?: string; options: SelectOption[] }[] {
  const runs: { group?: string; options: SelectOption[] }[] = [];
  for (const o of options) {
    const last = runs[runs.length - 1];
    if (last && last.group === o.group) last.options.push(o);
    else runs.push({ group: o.group, options: [o] });
  }
  return runs;
}

function SettingControl({
  def,
  value,
  disabled,
  onChange,
  error,
  setError,
}: {
  def: ValueSetting;
  value: unknown;
  disabled: boolean;
  onChange: (v: unknown) => void;
  error: string | null;
  setError: (e: string | null) => void;
}) {
  const c = def.control;
  const [draft, setDraft] = useState<string>(String(value ?? ""));
  useEffect(() => setDraft(String(value ?? "")), [value]);

  if (c.kind === "toggle") {
    return (
      <Switch
        checked={value === true}
        disabled={disabled}
        aria-label={def.label}
        onCheckedChange={(on) => onChange(on)}
      />
    );
  }
  if (c.kind === "select") {
    const options = typeof c.options === "function" ? c.options() : c.options;
    if (c.search) {
      return (
        <SearchSelect label={def.label} value={String(value)} options={options} disabled={disabled} onChange={onChange} />
      );
    }
    const known = c.fallback === undefined || options.some((o) => o.value === String(value));
    return (
      <Select value={known ? String(value) : c.fallback} disabled={disabled} onValueChange={(v) => onChange(v)}>
        <SelectTrigger size="sm" className="h-8 min-w-[9rem] max-w-[16rem] text-xs" aria-label={def.label}>
          <SelectValue placeholder="Choose…" />
        </SelectTrigger>
        <SelectContent>
          {groupOptions(options).map((run, i) =>
            run.group === undefined ? (
              run.options.map((o) => (
                <SelectItem key={o.value} value={o.value} className="text-xs">
                  <OptionContent option={o} />
                </SelectItem>
              ))
            ) : (
              <SelectGroup key={`${run.group}-${i}`}>
                <SelectLabel className="text-[11px]">{run.group}</SelectLabel>
                {run.options.map((o) => (
                  <SelectItem key={o.value} value={o.value} className="text-xs">
                    <OptionContent option={o} />
                  </SelectItem>
                ))}
              </SelectGroup>
            ),
          )}
        </SelectContent>
      </Select>
    );
  }
  if (c.kind === "slider") {
    return <SettingSlider def={def} control={c} value={value as number} disabled={disabled} onChange={onChange} />;
  }
  // number / text: a draft saved on Enter or blur.
  const commit = () => {
    if (draft === String(value ?? "")) {
      setError(null);
      return;
    }
    let next: unknown = draft;
    if (c.kind === "number") {
      const t = draft.trim();
      next = /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : NaN;
    }
    const msg = def.validate?.(next) ?? (c.kind === "number" && !Number.isFinite(next as number) ? "Enter a number." : null);
    if (msg) {
      setError(msg);
      return;
    }
    setError(null);
    onChange(next);
  };
  return (
    <div className="flex items-center gap-2">
      <Input
        value={draft}
        disabled={disabled}
        inputMode={c.kind === "number" ? "numeric" : undefined}
        maxLength={c.kind === "text" ? c.maxLength : undefined}
        placeholder={c.kind === "text" ? c.placeholder : undefined}
        aria-label={def.label}
        aria-invalid={error ? true : undefined}
        className={cn("h-8 text-xs", c.kind === "number" ? "w-24 text-right tabular-nums" : "w-48")}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
          if (e.key === "Escape" && draft !== String(value ?? "")) {
            e.stopPropagation();
            setDraft(String(value ?? ""));
            setError(null);
          }
        }}
      />
      {c.kind === "number" && c.unit && <span className="text-xs text-muted-foreground">{c.unit}</span>}
    </div>
  );
}

export function SettingRow({ def, highlight }: { def: SettingDef; highlight?: boolean }) {
  const value = useSettingValue(def);
  const applySetting = usePreferencesStore((s) => s.applySetting);
  const flash = usePreferencesStore((s) => s.flash);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<{ value: unknown; message: string } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const rowRef = useRef<HTMLDivElement>(null);

  const available = isAvailable(def);
  const valueDef = isValueSetting(def) ? def : null;
  // From the saved value: the reset button coming or going mid-drag would move
  // the slider out from under the pointer.
  const modified = valueDef ? !valuesEqual(savedValue(def.id, value), valueDef.default) : false;
  const apply = def.apply ?? "live";
  const locked = def.locked?.() ?? null;
  const note = locked ?? def.note?.() ?? null;
  const flashed = flash && flash.id === def.id && now - flash.at < 2600 ? flash : null;
  const noteShown = flash && flash.id === def.id && flash.ok && apply !== "live" && now - flash.at < 8000;

  // Re-render while a "Saved" mark or note is fading.
  useEffect(() => {
    if (!flash || flash.id !== def.id) return;
    setNow(Date.now());
    const t1 = setTimeout(() => setNow(Date.now()), 2700);
    const t2 = setTimeout(() => setNow(Date.now()), 8100);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [flash, def.id]);

  useEffect(() => {
    if (available) def.onShow?.();
  }, [available, def]);

  useEffect(() => {
    if (highlight) rowRef.current?.scrollIntoView({ block: "center" });
  }, [highlight]);

  const change = async (next: unknown) => {
    if (!valueDef) return;
    const message = def.confirm?.(next, value);
    if (message) {
      setPending({ value: next, message });
      return;
    }
    setPending(null);
    const err = await applySetting(def.id, next);
    setError(err && def.validate?.(next) ? err : null);
  };

  return (
    <div
      ref={rowRef}
      data-setting-id={def.id}
      className={cn(
        "relative grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-2 border-b border-border/60 py-3 pl-3 pr-1",
        !available && "opacity-55",
        highlight && "rounded-md bg-primary/5 ring-1 ring-primary/40",
      )}
    >
      {modified && (
        <span aria-hidden className="absolute left-0 top-3 bottom-3 w-[3px] rounded-full bg-emerald-500" />
      )}
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-[13px] font-medium text-foreground">{def.label}</span>
          {apply !== "live" && (
            <span className="rounded-full border border-border px-1.5 py-px text-[10px] text-muted-foreground">
              {APPLY_BADGE[apply]}
            </span>
          )}
          {def.confirm && (
            <span className="rounded-full border border-border px-1.5 py-px text-[10px] text-muted-foreground">
              Asks first
            </span>
          )}
          {flashed && (
            <span
              role="status"
              className={cn("text-[11px] font-medium", flashed.ok ? "text-emerald-500" : "text-amber-500")}
            >
              {flashed.ok ? "✓ Saved" : "Applied, not saved"}
            </span>
          )}
        </div>
        <p className="mt-0.5 text-xs text-muted-foreground">{def.liveDescription?.() ?? def.description}</p>
        {note && <p className="mt-0.5 text-xs text-amber-700 dark:text-amber-300">{note}</p>}
      </div>

      <div className="flex items-start gap-1">
        {def.control.kind === "custom" ? null : valueDef ? (
          <SettingControl
            def={valueDef}
            value={value}
            disabled={!available || locked !== null}
            onChange={(v) => void change(v)}
            error={error}
            setError={setError}
          />
        ) : def.control.kind === "action" ? (
          <Button
            size="sm"
            variant="outline"
            className="h-8 text-xs"
            disabled={!available}
            onClick={() => def.control.kind === "action" && void def.control.run()}
          >
            {def.control.buttonLabel}
          </Button>
        ) : null}
        {modified && available && !locked && def.resettable !== false && valueDef && (
          <Button
            size="icon"
            variant="ghost"
            className="h-8 w-8 text-muted-foreground"
            title={`Reset to ${formatValue(def, valueDef.default)}`}
            aria-label={`Reset ${def.label} to its default`}
            onClick={() => void change(valueDef.default)}
          >
            <RotateCcw className="h-3.5 w-3.5" />
          </Button>
        )}
        <Button
          size="icon"
          variant="ghost"
          className={cn("h-8 w-8 text-muted-foreground", open && "bg-accent text-foreground")}
          aria-expanded={open}
          aria-label={`Details for ${def.label}`}
          title="Details"
          onClick={() => setOpen((o) => !o)}
        >
          <ChevronDown className={cn("h-4 w-4 transition-transform", open && "rotate-180")} />
        </Button>
      </div>

      {def.control.kind === "custom" && (
        <div className={cn("col-span-2 min-w-0", !available && "pointer-events-none")}>{def.control.render()}</div>
      )}

      {error && (
        <div role="alert" className="col-span-2 rounded-md bg-amber-500/10 px-3 py-2 text-xs text-foreground">
          <span className="font-medium text-amber-600 dark:text-amber-400">Not saved.</span> {error}
          {valueDef && <> The previous value, {formatValue(def, value)}, is still in use.</>}
        </div>
      )}

      {pending && (
        <div className="col-span-2 flex flex-wrap items-center gap-2 rounded-md bg-primary/10 px-3 py-2 text-xs">
          <span className="min-w-[12rem] flex-1">{pending.message}</span>
          <Button
            size="sm"
            className="h-7 text-xs"
            onClick={async () => {
              const p = pending;
              setPending(null);
              await applySetting(def.id, p.value);
            }}
          >
            {typeof pending.value === "boolean" ? "Turn on" : `Change to ${formatValue(def, pending.value)}`}
          </Button>
          <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => setPending(null)}>
            Cancel
          </Button>
        </div>
      )}

      {noteShown && (
        <div className="col-span-2 rounded-md bg-emerald-500/10 px-3 py-2 text-xs">
          Saved. {def.applyNote ?? APPLY_TEXT[apply]}
        </div>
      )}

      {open && (
        <dl className="col-span-2 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1 rounded-md bg-muted/50 px-3 py-2 text-xs">
          {valueDef && (
            <>
              <dt className="text-muted-foreground">Default</dt>
              <dd>{formatValue(def, valueDef.default)}</dd>
            </>
          )}
          {def.alsoIn && (
            <>
              <dt className="text-muted-foreground">Also in</dt>
              <dd>{def.alsoIn}</dd>
            </>
          )}
          {valueDef && (
            <>
              <dt className="text-muted-foreground">Takes effect</dt>
              <dd>{def.applyNote ?? APPLY_TEXT[apply]}</dd>
              <dt className="text-muted-foreground">Saved</dt>
              <dd>{savedWhere(def)}</dd>
            </>
          )}
          {!available && (
            <>
              <dt className="text-muted-foreground">Availability</dt>
              <dd>
                Desktop app only.{" "}
                <button
                  type="button"
                  className="text-primary underline-offset-2 hover:underline"
                  onClick={() => void openExternal(settingDocsUrl("reference/browser-vs-desktop"))}
                >
                  Why?
                </button>
              </dd>
            </>
          )}
          <dt className="text-muted-foreground">Docs</dt>
          <dd>
            {def.docs ? (
              <button
                type="button"
                className="inline-flex items-center gap-1 text-primary underline-offset-2 hover:underline"
                onClick={() => void openExternal(settingDocsUrl(def.docs as string))}
              >
                Learn more <ExternalLink className="h-3 w-3" />
              </button>
            ) : (
              <span className="text-muted-foreground">Not documented yet.</span>
            )}
          </dd>
        </dl>
      )}

    </div>
  );
}
