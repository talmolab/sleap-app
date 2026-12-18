/**
 * The file browser window's frame (components/dialogs/browserChrome.tsx):
 * resizing a centered window from an edge or corner, and the dividers
 * between its panes.
 */
import { describe, it, expect, afterEach } from "../bun-test";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { PaneSplitter, ResizeHandles, clampWindowSize } from "@/components/dialogs/browserChrome";

afterEach(cleanup);

const MIN = { width: 600, height: 400 };

describe("clampWindowSize", () => {
  it("keeps a size between the minimum and the room the app's window leaves", () => {
    const viewport = { width: 1000, height: 800 };
    expect(clampWindowSize({ width: 900.4, height: 500.6 }, MIN, viewport)).toEqual({ width: 900, height: 501 });
    expect(clampWindowSize({ width: 100, height: 100 }, MIN, viewport)).toEqual(MIN);
    expect(clampWindowSize({ width: 5000, height: 5000 }, MIN, viewport)).toEqual({ width: 960, height: 736 });
  });

  it("never goes under the minimum, even in a window smaller than it", () => {
    expect(clampWindowSize({ width: 900, height: 900 }, MIN, { width: 500, height: 300 })).toEqual(MIN);
  });
});

describe("ResizeHandles", () => {
  function setup() {
    const sizes: { width: number; height: number }[] = [];
    const done: { width: number; height: number }[] = [];
    render(
      <ResizeHandles
        size={{ width: 900, height: 600 }}
        min={MIN}
        onResize={(s) => sizes.push(s)}
        onDone={(s) => done.push(s)}
      />,
    );
    return { sizes, done };
  }
  const handle = (label: string) => screen.getByRole("separator", { name: `Resize from the ${label}` });
  const drag = (el: HTMLElement, from: [number, number], to: [number, number]) => {
    fireEvent.pointerDown(el, { button: 0, clientX: from[0], clientY: from[1] });
    window.dispatchEvent(new MouseEvent("pointermove", { clientX: to[0], clientY: to[1] }));
    window.dispatchEvent(new MouseEvent("pointerup", { clientX: to[0], clientY: to[1] }));
  };

  it("has a handle on every edge and corner", () => {
    setup();
    expect(screen.getAllByRole("separator")).toHaveLength(8);
  });

  it("grows at twice the pointer's travel, so the edge of a centered window stays under it", () => {
    const { sizes, done } = setup();
    drag(handle("right edge"), [1000, 300], [1040, 380]);
    // Only the width: an edge doesn't change the other dimension.
    expect(sizes.at(-1)).toEqual({ width: 980, height: 600 });
    expect(done).toEqual([{ width: 980, height: 600 }]);
  });

  it("shrinks from the left and top by dragging inward, and both ways from a corner", () => {
    const { done } = setup();
    drag(handle("left edge"), [100, 300], [150, 300]);
    expect(done.at(-1)).toEqual({ width: 800, height: 600 });
    drag(handle("top left corner"), [100, 100], [80, 90]);
    expect(done.at(-1)).toEqual({ width: 940, height: 620 });
  });

  it("stops at the minimum", () => {
    const { done } = setup();
    drag(handle("bottom right corner"), [1000, 700], [0, 0]);
    expect(done.at(-1)).toEqual(MIN);
  });
});

describe("PaneSplitter", () => {
  function setup(side: "left" | "right") {
    const widths: number[] = [];
    const done: number[] = [];
    render(
      <PaneSplitter
        side={side}
        label="Resize the pane"
        width={300}
        min={200}
        max={400}
        onResize={(w) => widths.push(w)}
        onDone={(w) => done.push(w)}
      />,
    );
    return { widths, done, el: screen.getByRole("separator", { name: "Resize the pane" }) };
  }
  const drag = (el: HTMLElement, dx: number) => {
    fireEvent.pointerDown(el, { button: 0, clientX: 500, clientY: 10 });
    window.dispatchEvent(new MouseEvent("pointermove", { clientX: 500 + dx, clientY: 10 }));
    window.dispatchEvent(new MouseEvent("pointerup", { clientX: 500 + dx, clientY: 10 }));
  };

  it("widens the pane on its left when dragged right, within its limits", () => {
    const { done, el } = setup("left");
    drag(el, 40);
    expect(done).toEqual([340]);
    drag(el, 500);
    expect(done.at(-1)).toBe(400);
  });

  it("widens the pane on its right when dragged left", () => {
    const { done, el } = setup("right");
    drag(el, -60);
    expect(done).toEqual([360]);
    drag(el, 500);
    expect(done.at(-1)).toBe(200);
  });

  it("moves with the arrow keys, toward the pane to shrink it", () => {
    const { done, el } = setup("right");
    fireEvent.keyDown(el, { key: "ArrowLeft" });
    expect(done).toEqual([316]);
    fireEvent.keyDown(el, { key: "ArrowRight" });
    expect(done.at(-1)).toBe(284);
    expect(el).toHaveAttribute("aria-valuenow", "300");
  });
});
