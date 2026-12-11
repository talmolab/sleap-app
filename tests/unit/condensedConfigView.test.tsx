/**
 * The Condensed view renderer (dialogs/condensed/CondensedConfig.tsx): the
 * Full layout's slots move into the layout's boxes, in layout order; slots
 * the layout doesn't name go to "Other" in the Full order; nothing is left
 * behind and nothing is rendered twice.
 */

import { describe, it, expect, afterEach } from "../bun-test";
import { act, cleanup, render, screen } from "@testing-library/react";
import { useState } from "react";
import {
  CondensedScope,
  CondensedSlot,
  CondensedView,
  placedIds,
  unplacedIds,
  type CondensedLayout,
} from "@/components/dialogs/condensed/CondensedConfig";

afterEach(() => cleanup());

const LAYOUT: CondensedLayout = {
  header: ["top"],
  columns: [
    [{ title: "First", items: ["b", "a"] }],
    [{ title: "Second", items: [{ id: "c", wide: true }] }, { title: "Empty", items: ["nope"] }],
  ],
};

function Full({ showLate = false }: { showLate?: boolean }) {
  return (
    <div>
      <CondensedSlot id="top"><p>Top</p></CondensedSlot>
      <h3>Heading only in Full</h3>
      <CondensedSlot id="a"><input aria-label="A" defaultValue="1" /></CondensedSlot>
      <CondensedSlot id="x"><input aria-label="X" /></CondensedSlot>
      {showLate && <CondensedSlot id="late"><input aria-label="Late" /></CondensedSlot>}
      <CondensedSlot id="b"><input aria-label="B" /></CondensedSlot>
      <CondensedScope className="dim">
        <CondensedSlot id="c"><input aria-label="C" /></CondensedSlot>
      </CondensedScope>
      <CondensedSlot id="y"><input aria-label="Y" /></CondensedSlot>
    </div>
  );
}

const groupTitles = () =>
  Array.from(document.querySelectorAll<HTMLElement>("[data-condensed-group]")).map((g) => g.dataset.condensedGroup);
const labelsIn = (el: Element) => Array.from(el.querySelectorAll("input")).map((i) => i.getAttribute("aria-label"));
const group = (title: string) => document.querySelector(`[data-condensed-group="${title}"]`)!;

describe("placedIds / unplacedIds", () => {
  it("lists the header and every box's ids, in order", () => {
    expect(placedIds(LAYOUT)).toEqual(["top", "b", "a", "c", "nope"]);
  });
  it("keeps the unplaced ids in the given order, once each", () => {
    expect(unplacedIds(LAYOUT, ["top", "x", "a", "y", "x"])).toEqual(["x", "y"]);
  });
});

describe("CondensedView", () => {
  it("renders the Full layout as is when inactive", () => {
    render(<CondensedView active={false} layout={LAYOUT}><Full /></CondensedView>);
    expect(screen.getByText("Heading only in Full")).toBeInTheDocument();
    expect(labelsIn(document.body)).toEqual(["A", "X", "B", "C", "Y"]);
    expect(groupTitles()).toEqual([]);
  });

  it("moves each slot into its box, in layout order, and the rest into Other", () => {
    render(<CondensedView active layout={LAYOUT}><Full /></CondensedView>);
    // The box with no present slot is not shown.
    expect(groupTitles()).toEqual(["First", "Second", "Other"]);
    expect(labelsIn(group("First"))).toEqual(["B", "A"]);
    expect(labelsIn(group("Second"))).toEqual(["C"]);
    expect(labelsIn(group("Other"))).toEqual(["X", "Y"]);
  });

  it("leaves nothing interactive in the hidden Full layout, and renders each field once", () => {
    render(<CondensedView active layout={LAYOUT}><Full /></CondensedView>);
    const source = document.querySelector("[data-condensed-source]")!;
    expect(source.querySelectorAll("input").length).toBe(0);
    expect(document.querySelectorAll("input").length).toBe(5);
  });

  it("keeps a field's state: the same element moves, so its value stays", () => {
    function Toggleable() {
      const [on, setOn] = useState(false);
      return (
        <>
          <button onClick={() => setOn((v) => !v)}>switch</button>
          <CondensedView active={on} layout={LAYOUT}><Full /></CondensedView>
        </>
      );
    }
    render(<Toggleable />);
    expect(screen.getByLabelText<HTMLInputElement>("A").value).toBe("1");
    act(() => screen.getByText("switch").click());
    expect(screen.getByLabelText<HTMLInputElement>("A").value).toBe("1");
  });

  it("puts a slot that appears later in its place in Other (the Full order)", () => {
    const { rerender } = render(<CondensedView active layout={LAYOUT}><Full /></CondensedView>);
    rerender(<CondensedView active layout={LAYOUT}><Full showLate /></CondensedView>);
    expect(labelsIn(group("Other"))).toEqual(["X", "Late", "Y"]);
  });

  it("puts a slot nested in a placed slot right after its parent in Other", () => {
    render(
      <CondensedView active layout={LAYOUT}>
        <CondensedSlot id="x"><input aria-label="X" /></CondensedSlot>
        <CondensedSlot id="a">
          <input aria-label="A" />
          <CondensedSlot id="inner"><input aria-label="Inner" /></CondensedSlot>
        </CondensedSlot>
        <CondensedSlot id="y"><input aria-label="Y" /></CondensedSlot>
      </CondensedView>,
    );
    expect(labelsIn(group("First"))).toEqual(["A"]);
    expect(labelsIn(group("Other"))).toEqual(["X", "Inner", "Y"]);
  });

  it("carries a scope's classes to its slots", () => {
    render(<CondensedView active layout={LAYOUT}><Full /></CondensedView>);
    expect(screen.getByLabelText("C").closest(".dim")).not.toBeNull();
    expect(group("Second").contains(screen.getByLabelText("C"))).toBe(true);
  });

  it("puts header items above the boxes", () => {
    render(<CondensedView active layout={LAYOUT}><Full /></CondensedView>);
    const top = screen.getByText("Top");
    expect(top.closest("[data-condensed-group]")).toBeNull();
  });

  it("puts Other in a row under the columns by default", () => {
    render(<CondensedView active layout={LAYOUT}><Full /></CondensedView>);
    expect(groupTitles()).toEqual(["First", "Second", "Other"]);
    expect(group("Other").closest("[data-condensed-column]")).toBeNull();
  });

  it("puts Other at the bottom of the column the layout names", () => {
    render(<CondensedView active layout={{ ...LAYOUT, otherColumn: 1 }}><Full /></CondensedView>);
    const column = group("Other").closest<HTMLElement>("[data-condensed-column]");
    expect(column?.dataset.condensedColumn).toBe("1");
    expect(column?.lastElementChild).toBe(group("Other"));
    expect(column?.contains(group("Second"))).toBe(true);
  });
});
