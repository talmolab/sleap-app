/**
 * Menu bar hover switching: with one menu open, moving the pointer onto
 * another menu's trigger opens that menu. It broke when menus gained a fade-out
 * in src/index.css. The closing menu stayed mounted while it faded, saw focus
 * move into the next menu as focus leaving it, and closed the whole menu bar.
 * happy-dom never fires `animationend`, so a menu with an exit animation stays
 * mounted here for good, which makes the stray close easy to catch.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "../bun-test";
import { render, screen, fireEvent, cleanup, act } from "@testing-library/react";
import { useAppStore } from "@/stores/appStore";

vi.mock("@/lib/platform", () => ({
  isTauri: false,
  isMac: false,
  modKey: "Ctrl",
  altKey: "Alt",
}));

const indexCss = fs.readFileSync(
  path.resolve(import.meta.dir, "../../src/index.css"),
  "utf-8",
);

/**
 * The menu animation rules from src/index.css, in a form happy-dom applies.
 * happy-dom ignores nested rules (`sel { &[x] { ... } }`) and doesn't expand
 * the `animation` shorthand into `animation-name`, which is what Radix reads
 * to decide whether to wait before unmounting. So nested rules are flattened
 * and the shorthand rewritten, keeping the source order of the rules.
 */
function menuAnimationCss(): string {
  const start = indexCss.indexOf("/* Menus and popovers");
  const end = indexCss.indexOf("@keyframes menu-fade-in");
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const css = indexCss.slice(start, end).replace(/\/\*[\s\S]*?\*\//g, "");

  const out: string[] = [];
  // Outer rules are either `selectors { &a { ... } &b { ... } }` or flat.
  const outer = /([^{}]+)\{((?:[^{}]*\{[^{}]*\})+[^{}]*|[^{}]*)\}/g;
  for (const [, rawSelectors, body] of css.matchAll(outer)) {
    const selectors = rawSelectors.split(",").map((s) => s.trim());
    const nested = [...body.matchAll(/&([^{]+)\{([^}]*)\}/g)];
    const rules = nested.length
      ? nested.map(([, suffix, decls]) => [selectors.map((s) => s + suffix.trim()), decls] as const)
      : [[selectors, body] as const];
    for (const [sels, decls] of rules) {
      const name = /animation:\s*([\w-]+)/.exec(decls)?.[1];
      if (name) out.push(`${sels.join(", ")} { animation-name: ${name}; }`);
    }
  }
  expect(out.length).toBeGreaterThan(0);
  return out.join("\n");
}

let style: HTMLStyleElement;

beforeAll(() => {
  if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
  const proto = Element.prototype as unknown as Record<string, unknown>;
  proto.hasPointerCapture ??= () => false;
  proto.setPointerCapture ??= () => {};
  proto.releasePointerCapture ??= () => {};
  proto.scrollIntoView ??= () => {};
});

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState());
  style = document.createElement("style");
  style.textContent = menuAnimationCss();
  document.head.appendChild(style);
});

afterEach(() => {
  cleanup();
  style.remove();
});

const trigger = (name: string) => screen.getByRole("menuitem", { name });

/** Let Radix's deferred focus-outside listeners attach. */
const flush = () => act(() => new Promise((r) => setTimeout(r, 0)));

describe("MenuBar hover switching", () => {
  it("opens the hovered menu when another menu is already open", async () => {
    const { MenuBar } = await import("@/components/layout/MenuBar");
    render(<MenuBar />);

    fireEvent.pointerDown(trigger("File"), { button: 0, ctrlKey: false });
    await flush();
    expect(trigger("File").getAttribute("data-state")).toBe("open");

    for (const next of ["Go", "View", "File"]) {
      fireEvent.pointerEnter(trigger(next));
      await flush();
      expect(trigger(next).getAttribute("data-state")).toBe("open");
      const open = Array.from(
        document.querySelectorAll('[data-slot="menubar-trigger"][data-state="open"]'),
      ).map((t) => t.textContent);
      expect(open).toEqual([next]);
    }
  });
});
