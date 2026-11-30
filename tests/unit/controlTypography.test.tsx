/**
 * Compact shadcn/ui control typography tests:
 * - Verifies `src/index.css` normalizes shadcn's oversized defaults (`text-base`
 *   + `md:text-sm` on Input; `text-sm` / `py-1.5` on Select, DropdownMenu,
 *   ContextMenu, and Label) to compact `text-xs` without modifying
 *   `src/components/ui/*`.
 * - Verifies explicit caller size classes (`text-xs`, `text-[10px]`,
 *   `text-[11px]`, `text-sm`, `text-lg`) are honored and never clobbered by
 *   shadcn's `md:text-sm` on Input.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, afterEach } from "../bun-test";
import { render, cleanup } from "@testing-library/react";
import { Input } from "@/components/ui/input";
import { NumberInput } from "@/components/NumberInput";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu";

const INDEX_CSS_PATH = path.resolve(import.meta.dir, "../../src/index.css");
const indexCss = fs.readFileSync(INDEX_CSS_PATH, "utf-8");

/** Extract the compact shadcn typography section from `src/index.css`. */
function extractTypographyOverridesCss(): string {
  const start = indexCss.indexOf("Compact shadcn/ui control typography");
  expect(start).toBeGreaterThan(-1);
  const commentStart = indexCss.lastIndexOf("/*", start);
  const nextComment = indexCss.indexOf("/* Subtle focus ring", start);
  expect(nextComment).toBeGreaterThan(commentStart);
  return indexCss.slice(commentStart, nextComment);
}

/**
 * Mount a stylesheet simulating Tailwind v4's utilities (with desktop
 * `md:text-sm` placed after unprefixed size utilities, just like Tailwind's
 * `@media (min-width: 48rem)` output) followed by our unlayered overrides from
 * `src/index.css` (comments/newlines collapsed for happy-dom's CSS parser).
 */
function mountTypographyStyles(): HTMLStyleElement {
  const overrides = extractTypographyOverridesCss()
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\s+/g, " ")
    .trim();

  const style = document.createElement("style");
  style.textContent = `
    :root {
      --text-xs: 0.75rem;
      --text-xs--line-height: calc(1 / 0.75);
      --text-sm: 0.875rem;
      --text-sm--line-height: calc(1.25 / 0.875);
      --text-base: 1rem;
      --text-base--line-height: calc(1.5 / 1);
      --text-lg: 1.125rem;
      --text-lg--line-height: calc(1.75 / 1.125);
    }
    .text-xs { font-size: var(--text-xs); line-height: var(--text-xs--line-height); }
    .text-sm { font-size: var(--text-sm); line-height: var(--text-sm--line-height); }
    .text-base { font-size: var(--text-base); line-height: var(--text-base--line-height); }
    .text-lg { font-size: var(--text-lg); line-height: var(--text-lg--line-height); }
    .text-\\[10px\\] { font-size: 10px; }
    .text-\\[11px\\] { font-size: 11px; }
    .py-1\\.5 { padding-top: 0.375rem; padding-bottom: 0.375rem; }
    .py-2 { padding-top: 0.5rem; padding-bottom: 0.5rem; }
    .md\\:text-sm { font-size: var(--text-sm); line-height: var(--text-sm--line-height); }
    ${overrides}
  `;
  document.head.appendChild(style);
  return style;
}

describe("Compact shadcn/ui control typography overrides", () => {
  const mountedStyles: HTMLStyleElement[] = [];

  afterEach(() => {
    cleanup();
    while (mountedStyles.length > 0) {
      mountedStyles.pop()?.remove();
    }
  });

  it("places typography overrides outside @layer so they beat Tailwind v4 @layer utilities", () => {
    const section = extractTypographyOverridesCss();
    expect(section).not.toContain("@layer");
    // Ensure the section sits after the final `@layer base` block in index.css.
    const lastLayerIdx = indexCss.lastIndexOf("@layer ");
    const sectionIdx = indexCss.indexOf("Compact shadcn/ui control typography");
    expect(sectionIdx).toBeGreaterThan(lastLayerIdx);
  });

  it("keeps Input default at text-xs, prevents md:text-sm from clobbering text-xs / text-[10px] / text-[11px], and preserves explicit text-sm / text-lg", () => {
    mountedStyles.push(mountTypographyStyles());

    const { getByTestId } = render(
      <div>
        {/* Sanity control without data-slot="input": proves md:text-sm beats text-xs without our override */}
        <input data-testid="control-unfixed" className="md:text-sm text-xs" />
        <Input data-testid="input-default" />
        <Input data-testid="input-xs" className="h-7 text-xs font-mono" />
        <Input data-testid="input-11" className="h-6 text-[11px]" />
        <NumberInput
          data-testid="input-10"
          value={20}
          onCommit={() => {}}
          className="h-6 text-[10px] w-20"
        />
        <Input data-testid="input-sm" className="h-9 text-sm" />
        <Input data-testid="input-lg" className="h-10 text-lg" />
      </div>,
    );

    const control = getByTestId("control-unfixed");
    const def = getByTestId("input-default");
    const xs = getByTestId("input-xs");
    const px11 = getByTestId("input-11");
    const px10 = getByTestId("input-10");
    const sm = getByTestId("input-sm");
    const lg = getByTestId("input-lg");

    // Without our override, md:text-sm clobbers text-xs to 0.875rem (14px).
    expect(getComputedStyle(control).fontSize).toBe("14px");

    // Verify shadcn's md:text-sm really is present on all rendered inputs
    // (proving this test exercises the actual tailwind-merge behavior).
    for (const el of [def, xs, px11, px10, sm, lg]) {
      expect(el.className).toContain("md:text-sm");
    }

    // Computed font-size checks (root = 16px in happy-dom: 0.75rem=12px, 0.875rem=14px, 1.125rem=18px).
    expect(getComputedStyle(def).fontSize).toBe("12px");
    expect(getComputedStyle(xs).fontSize).toBe("12px");
    expect(getComputedStyle(px11).fontSize).toBe("11px");
    expect(getComputedStyle(px10).fontSize).toBe("10px");
    expect(getComputedStyle(sm).fontSize).toBe("14px");
    expect(getComputedStyle(lg).fontSize).toBe("18px");
  });

  it("compacts SelectTrigger, SelectItem, DropdownMenu controls, ContextMenu controls, and Label to text-xs while keeping explicit overrides", () => {
    mountedStyles.push(mountTypographyStyles());

    const { getByTestId } = render(
      <div>
        <Select open value="a" onValueChange={() => {}}>
          <SelectTrigger data-testid="select-trigger-default">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="a" data-testid="select-item-default">
              Preset: Centroid (Medium RF)
            </SelectItem>
            <SelectItem value="b" data-testid="select-item-lg" className="text-lg">
              Large explicit item
            </SelectItem>
          </SelectContent>
        </Select>

        <Select value="a" onValueChange={() => {}}>
          <SelectTrigger data-testid="select-trigger-10" className="h-6 text-[10px]">
            <SelectValue />
          </SelectTrigger>
        </Select>

        <DropdownMenu open>
          <DropdownMenuContent>
            <DropdownMenuLabel data-testid="dm-label">Section</DropdownMenuLabel>
            <DropdownMenuItem data-testid="dm-item">Action</DropdownMenuItem>
            <DropdownMenuItem data-testid="dm-item-11" className="text-[11px]">
              Smaller action
            </DropdownMenuItem>
            <DropdownMenuCheckboxItem data-testid="dm-check" checked>
              Toggle
            </DropdownMenuCheckboxItem>
            <DropdownMenuRadioGroup value="r1">
              <DropdownMenuRadioItem data-testid="dm-radio" value="r1">
                Choice
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger data-testid="dm-sub">More</DropdownMenuSubTrigger>
            </DropdownMenuSub>
          </DropdownMenuContent>
        </DropdownMenu>

        <div data-slot="context-menu-item" data-testid="cm-item" className="py-1.5 text-sm">
          Context action
        </div>

        <Label data-testid="label-default">Training Labels</Label>
        <Label data-testid="label-base" className="text-base">
          Large Label
        </Label>
      </div>,
    );

    expect(getComputedStyle(getByTestId("select-trigger-default")).fontSize).toBe("12px");
    expect(getComputedStyle(getByTestId("select-trigger-default")).paddingTop).toBe("4px");
    expect(getComputedStyle(getByTestId("select-trigger-10")).fontSize).toBe("10px");
    expect(getComputedStyle(getByTestId("select-item-default")).fontSize).toBe("12px");
    expect(getComputedStyle(getByTestId("select-item-default")).paddingTop).toBe("4px");
    expect(getComputedStyle(getByTestId("select-item-lg")).fontSize).toBe("18px");

    for (const id of ["dm-label", "dm-item", "dm-check", "dm-radio", "dm-sub", "cm-item"]) {
      const el = getByTestId(id);
      expect(getComputedStyle(el).fontSize).toBe("12px");
      expect(getComputedStyle(el).paddingTop).toBe("4px");
    }
    expect(getComputedStyle(getByTestId("dm-item-11")).fontSize).toBe("11px");

    expect(getComputedStyle(getByTestId("label-default")).fontSize).toBe("12px");
    expect(getComputedStyle(getByTestId("label-base")).fontSize).toBe("16px");
  });
});
