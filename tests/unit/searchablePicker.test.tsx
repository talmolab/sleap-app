/**
 * The general searchable picker (`SearchablePicker`) and `ChoiceSwitch`,
 * which shows a segmented switch for up to 3 items and the picker from 4 up.
 */
import { describe, it, expect, beforeAll } from "../bun-test";
import { mock } from "bun:test";
import { render, screen, fireEvent, act } from "@testing-library/react";
import {
  ChoiceSwitch,
  PICKER_MIN_ITEMS,
  SearchablePicker,
  filterPickerItems,
  usesPicker,
} from "@/components/common/SearchablePicker";

beforeAll(() => {
  // cmdk and Radix Popover need these in happy-dom.
  if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};
});

interface Item {
  id: string;
  name: string;
  kind: string;
}
const ITEMS: Item[] = [
  { id: "0", name: "mouse", kind: "pose" },
  { id: "1", name: "pellet", kind: "point" },
  { id: "2", name: "Mouse tail", kind: "pose" },
  { id: "3", name: "lever", kind: "point" },
  { id: "4", name: "cage corner", kind: "point" },
];
const label = (i: Item) => i.name;
const value = (i: Item) => i.id;
const kw = (i: Item) => [i.kind];

describe("filterPickerItems", () => {
  it("keeps everything for an empty or blank query", () => {
    expect(filterPickerItems(ITEMS, "", label)).toEqual(ITEMS);
    expect(filterPickerItems(ITEMS, "   ", label)).toEqual(ITEMS);
  });

  it("matches substrings ignoring case, keeping order", () => {
    expect(filterPickerItems(ITEMS, "MOUSE", label).map(label)).toEqual(["mouse", "Mouse tail"]);
    expect(filterPickerItems(ITEMS, "er", label).map(label)).toEqual(["lever", "cage corner"]);
  });

  it("needs every word, in any order", () => {
    expect(filterPickerItems(ITEMS, "tail mouse", label).map(label)).toEqual(["Mouse tail"]);
    expect(filterPickerItems(ITEMS, "mouse lever", label)).toEqual([]);
  });

  it("also matches extra search words", () => {
    expect(filterPickerItems(ITEMS, "point", label, kw).map(label)).toEqual(["pellet", "lever", "cage corner"]);
    expect(filterPickerItems(ITEMS, "point", label)).toEqual([]);
  });
});

describe("usesPicker", () => {
  it("switches to the picker at 4 items", () => {
    expect(PICKER_MIN_ITEMS).toBe(4);
    expect(usesPicker(1)).toBe(false);
    expect(usesPicker(3)).toBe(false);
    expect(usesPicker(4)).toBe(true);
    expect(usesPicker(40)).toBe(true);
    expect(usesPicker(2, 2)).toBe(true);
  });
});

describe("ChoiceSwitch", () => {
  it("shows a segmented switch for 3 items or fewer", () => {
    const onChange = mock((_v: string) => {});
    render(
      <ChoiceSwitch items={ITEMS.slice(0, 3)} getValue={value} getLabel={label} value="0"
        onValueChange={onChange} testId="sw" segmentTestId={(i) => `seg-${i.name}`} />,
    );
    expect(screen.getByTestId("sw")).toBeTruthy();
    expect(screen.queryByTestId("sw-picker")).toBeNull();
    expect(screen.getByTestId("seg-mouse").getAttribute("data-state")).toBe("active");
    fireEvent.mouseDown(screen.getByTestId("seg-pellet"));
    expect(onChange).toHaveBeenCalledWith("1");
  });

  it("shows the searchable picker from 4 items", () => {
    render(
      <ChoiceSwitch items={ITEMS.slice(0, 4)} getValue={value} getLabel={label} value="3"
        onValueChange={() => {}} testId="sw" segmentTestId={(i) => `seg-${i.name}`} />,
    );
    expect(screen.queryByTestId("sw")).toBeNull();
    expect(screen.queryByTestId("seg-mouse")).toBeNull();
    const trigger = screen.getByTestId("sw-picker");
    expect(trigger.getAttribute("role")).toBe("combobox");
    expect(trigger.textContent).toContain("lever");
  });
});

describe("SearchablePicker", () => {
  const open = () => {
    const trigger = screen.getByTestId("pk");
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
    fireEvent.click(trigger);
  };

  it("lists every item, filters as you type, and picks one", async () => {
    const onChange = mock((_v: string, _item: Item) => {});
    render(
      <SearchablePicker items={ITEMS} getValue={value} getLabel={label} getKeywords={kw} value="0"
        onValueChange={onChange} testId="pk" searchPlaceholder="Search skeletons…" />,
    );
    expect(screen.getByTestId("pk").textContent).toContain("mouse");
    open();
    const input = await screen.findByPlaceholderText("Search skeletons…");
    for (const i of ITEMS) expect(screen.getByTestId(`pk-option-${i.name}`)).toBeTruthy();

    act(() => {
      fireEvent.change(input, { target: { value: "point" } });
    });
    expect(screen.queryByTestId("pk-option-mouse")).toBeNull();
    expect(screen.getByTestId("pk-option-lever")).toBeTruthy();
    expect(screen.getByTestId("pk-option-cage corner")).toBeTruthy();

    act(() => {
      fireEvent.click(screen.getByTestId("pk-option-lever"));
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0]).toBe("3");
    expect(onChange.mock.calls[0][1]).toEqual(ITEMS[3]);
  });

  it("says so when nothing matches", async () => {
    render(
      <SearchablePicker items={ITEMS} getValue={value} getLabel={label} value={null}
        onValueChange={() => {}} testId="pk" placeholder="Pick a skeleton" searchPlaceholder="Search…"
        emptyText="No skeleton matches." />,
    );
    expect(screen.getByTestId("pk").textContent).toContain("Pick a skeleton");
    open();
    const search = await screen.findByPlaceholderText("Search…");
    act(() => {
      fireEvent.change(search, { target: { value: "zebra" } });
    });
    expect(await screen.findByText("No skeleton matches.")).toBeTruthy();
  });
});
