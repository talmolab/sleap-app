/**
 * The "Condensed" view of a Full Configuration window: the same fields,
 * regrouped into boxes in the order PyQt SLEAP's dialogs use.
 *
 * How it works: a dialog keeps rendering its Full layout, with each field
 * (or tight group of fields) wrapped in a `CondensedSlot` that has an id.
 * Without a `CondensedView` around it (the Full view), a slot renders its
 * children in place. Inside an active `CondensedView`, the Full layout is
 * kept mounted but hidden, and every slot portals its children into the
 * box that the layout puts its id in. So both views run the very same
 * components, bound to the very same store: switching views can't change
 * a value, and no field is left behind, since a slot whose id the layout
 * doesn't name goes to a final "Other" box, in the Full view's order.
 *
 * Layouts are plain data (see ./layouts.ts), so another dialog only needs
 * slots and a layout.
 */
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

/** A field in a layout: its slot id, optionally spanning the box's full width. */
export type CondensedItem = string | { id: string; wide?: boolean };

/** One titled box of fields. */
export interface CondensedGroup {
  title: string;
  items: CondensedItem[];
}

export interface CondensedLayout {
  /** Untitled, full-width items above the boxes (PyQt's config picker row). */
  header?: CondensedItem[];
  /** Columns of boxes, left to right, each box top to bottom (PyQt's columns). */
  columns: CondensedGroup[][];
  /** Title of the box that collects the slots the layout doesn't place. */
  otherTitle?: string;
  /** Unplaced slots that take the "Other" box's full width (tall or wide ones). */
  otherWide?: string[];
  /**
   * Put the "Other" box at the bottom of this column (0-based) instead of in
   * a full-width row under all the columns.
   */
  otherColumn?: number;
}

export const OTHER_GROUP_TITLE = "Other";

export function itemId(item: CondensedItem): string {
  return typeof item === "string" ? item : item.id;
}

function itemWide(item: CondensedItem): boolean {
  return typeof item !== "string" && !!item.wide;
}

/** Every slot id a layout places, in layout order. */
export function placedIds(layout: CondensedLayout): string[] {
  return [
    ...(layout.header ?? []).map(itemId),
    ...layout.columns.flat().flatMap((g) => g.items.map(itemId)),
  ];
}

/**
 * The slots that go to the "Other" box: the ones present that the layout
 * doesn't place, in the order given (the Full view's order).
 */
export function unplacedIds(layout: CondensedLayout, present: readonly string[]): string[] {
  const placed = new Set(placedIds(layout));
  return present.filter((id, i) => !placed.has(id) && present.indexOf(id) === i);
}

interface HostContext {
  register: (id: string) => void;
  unregister: (id: string) => void;
  target: (id: string) => HTMLElement | null;
}

const HostCtx = createContext<HostContext | null>(null);
/** Classes a `CondensedScope` adds to the slots inside it, wherever they land. */
const ScopeClassCtx = createContext<string>("");
const InSlotCtx = createContext(false);

/** True while rendering inside an active Condensed view (for denser rows). */
export function useCondensed(): boolean {
  return useContext(HostCtx) !== null;
}

/** True inside a CondensedSlot (so a field doesn't wrap itself twice). */
export function useInCondensedSlot(): boolean {
  return useContext(InSlotCtx);
}

/**
 * Marks a field for the Condensed view. In the Full view it renders its
 * children where they are; in the Condensed view it moves them to the box
 * its id belongs to.
 */
export function CondensedSlot({ id, children }: { id: string; children: React.ReactNode }) {
  const host = useContext(HostCtx);
  const scopeClass = useContext(ScopeClassCtx);
  const register = host?.register;
  const unregister = host?.unregister;
  useLayoutEffect(() => {
    if (!register || !unregister) return;
    register(id);
    return () => unregister(id);
  }, [register, unregister, id]);
  const inner = <InSlotCtx.Provider value={true}>{children}</InSlotCtx.Provider>;
  if (!host) return inner;
  const target = host.target(id);
  return (
    <>
      <span hidden data-condensed-marker={id} />
      {target &&
        createPortal(
          scopeClass ? <div className={scopeClass}>{inner}</div> : inner,
          target,
        )}
    </>
  );
}

/**
 * A wrapper whose look (e.g. "dimmed while locked") must follow its fields
 * into the Condensed view's boxes. Renders `<div className>` in the Full
 * view; `carry` (default: `className`) is added around each slot inside it
 * wherever the slot lands.
 */
export function CondensedScope({
  className,
  carry = className,
  children,
}: {
  className: string;
  carry?: string;
  children: React.ReactNode;
}) {
  const outer = useContext(ScopeClassCtx);
  const merged = [outer, carry].filter(Boolean).join(" ");
  return (
    <ScopeClassCtx.Provider value={merged}>
      <div className={className}>{children}</div>
    </ScopeClassCtx.Provider>
  );
}

/**
 * A box with a title, PyQt's QGroupBox. A shade lighter than the window
 * (`bg-card`) so each box reads as one block against the dark background.
 */
function GroupBox({ title, children, testId }: { title: string; children: React.ReactNode; testId?: string }) {
  return (
    <fieldset
      className="min-w-0 rounded-md border border-border bg-card px-3 pb-2.5 pt-1 mb-3"
      data-testid={testId}
      data-condensed-group={title}
    >
      {title && <legend className="rounded-sm bg-card px-1 text-sm font-medium">{title}</legend>}
      <div className="grid grid-cols-[repeat(auto-fill,minmax(17rem,1fr))] gap-x-6 gap-y-2 items-center">
        {children}
      </div>
    </fieldset>
  );
}

/**
 * Denser fields: smaller controls and padding than the Full view. A field's
 * label gets a minimum width, so the controls below one another line up in a
 * column (PyQt's form layout) with room between label, control and any
 * checkbox after it.
 */
const DENSE =
  "text-sm [&_.h-9]:h-8 [&_.h-10]:h-8 [&_.py-2\\.5]:py-1 [&_.gap-6]:gap-3 [&_.space-y-2>*+*]:mt-1 [&_[data-slot=select-trigger]]:max-w-full [&_[data-slot=select-trigger]]:min-w-0 [&_[data-search-field].gap-2]:gap-3 [&_[data-search-field]>span:first-child]:min-w-[7.5rem]";

/**
 * Shows `children` (the Full layout, with slots) as boxes laid out by
 * `layout` when `active`; otherwise renders `children` as they are.
 */
export function CondensedView({
  active,
  layout,
  className = "",
  testId,
  children,
}: {
  active: boolean;
  layout: CondensedLayout;
  className?: string;
  testId?: string;
  children: React.ReactNode;
}) {
  if (!active) return <>{children}</>;
  return (
    <ActiveCondensedView layout={layout} className={className} testId={testId}>
      {children}
    </ActiveCondensedView>
  );
}

function ActiveCondensedView({
  layout,
  className,
  testId,
  children,
}: {
  layout: CondensedLayout;
  className: string;
  testId?: string;
  children: React.ReactNode;
}) {
  // Slots present right now, in the Full view's order (read from their markers).
  const [present, setPresent] = useState<string[]>([]);
  const [targets, setTargets] = useState<Map<string, HTMLElement>>(() => new Map());
  const rootRef = useRef<HTMLDivElement>(null);
  const counts = useRef(new Map<string, number>());
  const [version, setVersion] = useState(0);

  const register = useCallback((id: string) => {
    counts.current.set(id, (counts.current.get(id) ?? 0) + 1);
    setVersion((v) => v + 1);
  }, []);
  const unregister = useCallback((id: string) => {
    const n = (counts.current.get(id) ?? 1) - 1;
    if (n <= 0) counts.current.delete(id);
    else counts.current.set(id, n);
    setVersion((v) => v + 1);
  }, []);

  // Order the present slots by where their markers sit in the Full layout.
  // A slot nested in another slot has its marker inside the box its parent
  // moved to: it goes right after its parent.
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const ordered: string[] = [];
    const nested: [string, string][] = [];
    root.querySelectorAll<HTMLElement>("[data-condensed-marker]").forEach((el) => {
      const id = el.dataset.condensedMarker;
      if (!id || !counts.current.has(id) || ordered.includes(id)) return;
      const parent = el.closest("[data-condensed-source]") ? null : el.closest<HTMLElement>("[data-condensed-target]");
      if (parent?.dataset.condensedTarget) nested.push([id, parent.dataset.condensedTarget]);
      else ordered.push(id);
    });
    for (const [id, parent] of nested) {
      if (ordered.includes(id)) continue;
      const at = ordered.indexOf(parent);
      ordered.splice(at < 0 ? ordered.length : at + 1, 0, id);
    }
    // Slots whose marker isn't in the DOM yet still count.
    for (const id of counts.current.keys()) if (!ordered.includes(id)) ordered.push(id);
    setPresent((prev) => (prev.length === ordered.length && prev.every((x, i) => x === ordered[i]) ? prev : ordered));
  }, [version, targets]);

  const setTarget = useCallback((id: string, el: HTMLElement | null) => {
    setTargets((prev) => {
      if (el ? prev.get(id) === el : !prev.has(id)) return prev;
      const next = new Map(prev);
      if (el) next.set(id, el);
      else next.delete(id);
      return next;
    });
  }, []);

  // One stable ref callback per id, so re-renders don't detach and re-attach targets.
  const refCallbacks = useRef(new Map<string, (el: HTMLElement | null) => void>());
  const targetRef = (id: string) => {
    let cb = refCallbacks.current.get(id);
    if (!cb) {
      cb = (el) => setTarget(id, el);
      refCallbacks.current.set(id, cb);
    }
    return cb;
  };

  const ctx = useMemo<HostContext>(
    () => ({ register, unregister, target: (id) => targets.get(id) ?? null }),
    [register, unregister, targets],
  );

  const presentSet = new Set(present);
  const other = unplacedIds(layout, present);
  const renderItems = (items: CondensedItem[]) =>
    items
      .filter((it) => presentSet.has(itemId(it)))
      .map((it) => (
        <div
          key={itemId(it)}
          ref={targetRef(itemId(it))}
          className={`min-w-0 ${itemWide(it) ? "col-span-full" : ""}`}
          data-condensed-target={itemId(it)}
        />
      ));
  const renderGroup = (g: CondensedGroup) =>
    g.items.some((it) => presentSet.has(itemId(it))) ? (
      <GroupBox key={g.title} title={g.title}>{renderItems(g.items)}</GroupBox>
    ) : null;

  const otherBox =
    other.length > 0 ? (
      <GroupBox title={layout.otherTitle ?? OTHER_GROUP_TITLE} testId="condensed-other">
        {renderItems(other.map((id) => ({ id, wide: layout.otherWide?.includes(id) ?? false })))}
      </GroupBox>
    ) : null;

  const header = (layout.header ?? []).filter((it) => presentSet.has(itemId(it)));
  const columns = layout.columns;
  // PyQt's columns, side by side (wrapping when the window is narrow). The
  // Other box sits under one of them, or in a row under all of them.
  const otherColumn =
    layout.otherColumn !== undefined && layout.otherColumn < columns.length ? layout.otherColumn : null;
  const body = (
    <>
      <div className="flex flex-wrap items-start gap-4">
        {columns.map((col, i) => (
          <div key={i} className="min-w-[18rem] flex-1" data-condensed-column={i}>
            {col.map(renderGroup)}
            {i === otherColumn && otherBox}
          </div>
        ))}
      </div>
      {otherColumn === null && otherBox}
    </>
  );

  return (
    <HostCtx.Provider value={ctx}>
      <div ref={rootRef} className={className} data-testid={testId}>
        {/* The Full layout stays mounted (hidden): its slots portal into the boxes. */}
        <div hidden data-condensed-source="">{children}</div>
        <div className={DENSE}>
          {header.length > 0 && (
            <div className="mb-3 space-y-2">{renderItems(header.map((it) => ({ id: itemId(it), wide: true })))}</div>
          )}
          {body}
        </div>
      </div>
    </HostCtx.Provider>
  );
}
