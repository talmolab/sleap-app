/**
 * Shared building blocks for the side-tab panels that set up a job
 * (Training, Inference): collapsible sections, field labels with hover
 * help, and the help icon itself. Both panels use these so their sections
 * open, look and space the same way.
 */
import { useState } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, ChevronRight, HelpCircle } from "lucide-react";

/**
 * Hover-help icon with a floating tooltip, portaled to `document.body`.
 * A plain `title` attribute doesn't reliably render in the Tauri desktop
 * WebView, so this draws its own tooltip.
 */
export function HelpTooltip({ text }: { text: string }) {
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  return (
    <span
      className="cursor-help"
      onMouseEnter={(e) => {
        const rect = e.currentTarget.getBoundingClientRect();
        setPos({ x: rect.left + rect.width / 2, y: rect.top });
      }}
      onMouseLeave={() => setPos(null)}
    >
      <HelpCircle className="h-3 w-3 text-muted-foreground/50 hover:text-muted-foreground" />
      {pos && createPortal(
        <span
          className="fixed z-[9999] px-2.5 py-1.5 text-[10px] bg-popover border rounded-md shadow-lg w-56 text-foreground leading-relaxed"
          style={{ left: pos.x, top: pos.y - 6, transform: "translate(-50%, -100%)" }}
        >
          {text}
        </span>,
        document.body,
      )}
    </span>
  );
}

/**
 * A collapsible section of a job panel: a chevron + title header that
 * toggles its body. The body is indented and its fields spaced evenly.
 */
export function PanelSection({
  title,
  defaultOpen = false,
  testId,
  children,
}: {
  title: string;
  defaultOpen?: boolean;
  /** `data-testid` on the section; its header gets `${testId}-header`. */
  testId?: string;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div data-testid={testId}>
      <button
        type="button"
        className="flex items-center gap-1 w-full text-left py-1"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        data-testid={testId ? `${testId}-header` : undefined}
      >
        {open ? (
          <ChevronDown className="h-3 w-3 text-muted-foreground" />
        ) : (
          <ChevronRight className="h-3 w-3 text-muted-foreground" />
        )}
        <span className="text-xs font-medium">{title}</span>
      </button>
      {open && <div className="pl-4 space-y-2 pb-1">{children}</div>}
    </div>
  );
}

/**
 * A field's label, with optional hover help. Used above a full-width
 * control (`space-y-1` block) and to the left of a compact one
 * (`justify-between` row).
 */
export function PanelFieldLabel({
  label,
  help,
  htmlFor,
}: {
  label: React.ReactNode;
  help?: string;
  htmlFor?: string;
}) {
  const content = (
    <>
      {label}
      {help && <HelpTooltip text={help} />}
    </>
  );
  const className = "text-[10px] text-muted-foreground shrink-0 flex items-center gap-1";
  return htmlFor ? (
    <label htmlFor={htmlFor} className={className}>{content}</label>
  ) : (
    <span className={className}>{content}</span>
  );
}

/** A warning banner at the top of a job panel (e.g. no labels, no sleap-nn). */
export function PanelBanner({
  icon,
  children,
  testId,
}: {
  icon: React.ReactNode;
  children: React.ReactNode;
  testId?: string;
}) {
  return (
    <div
      className="mx-3 mt-2 flex items-start gap-2 rounded-md border border-yellow-500/50 bg-yellow-500/10 px-2 py-1.5"
      data-testid={testId}
    >
      {icon}
      <div className="text-xs text-yellow-500">{children}</div>
    </div>
  );
}
