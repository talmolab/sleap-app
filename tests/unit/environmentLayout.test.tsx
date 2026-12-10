/**
 * The one status badge every updatable component in the Environment panel
 * shows. Why: "no badge" next to a version reads as "nothing to do", so a
 * check that couldn't run must say so rather than look current.
 */
import { describe, it, expect, afterEach } from "../bun-test";
import { cleanup, render, screen } from "@testing-library/react";
import {
  stateFromFlag,
  UNKNOWN_TITLE,
  UpdateBadge,
  type UpdateState,
} from "@/components/panels/environmentLayout";

afterEach(cleanup);

describe("stateFromFlag", () => {
  it("maps the backend's tri-state update flag", () => {
    expect(stateFromFlag(true, "1.2.4")).toEqual({ kind: "update", to: "1.2.4" });
    expect(stateFromFlag(false, "1.2.3")).toEqual({ kind: "current" });
    // null/undefined: the check timed out or failed -- unknown, not current.
    expect(stateFromFlag(null, null)).toEqual({ kind: "unknown" });
    expect(stateFromFlag(undefined)).toEqual({ kind: "unknown" });
  });
});

describe("UpdateBadge", () => {
  const badge = (state: UpdateState | null) => {
    const { container } = render(<UpdateBadge state={state} />);
    return container;
  };

  it("labels each state, with the details in the tooltip", () => {
    const cases: [UpdateState, string, string | null][] = [
      [{ kind: "current" }, "up to date", null],
      [{ kind: "update", to: "1.2.4" }, "↑ v1.2.4", "v1.2.4 is available"],
      [{ kind: "update" }, "update available", null],
      [{ kind: "update", label: "newer commit", title: "main is at abc" }, "newer commit", "main is at abc"],
      [{ kind: "switch", to: "1.2.3" }, "↓ v1.2.3", "The selected channel's version, v1.2.3, is older than the one installed"],
      [{ kind: "checking" }, "Checking...", null],
      [{ kind: "failed", reason: "offline" }, "Check failed", "offline"],
      [{ kind: "missing" }, "not installed", null],
      [{ kind: "unknown" }, "couldn't check", UNKNOWN_TITLE],
      [{ kind: "unknown", title: "no branch" }, "couldn't check", "no branch"],
      [{ kind: "external", label: "package manager", title: "brew" }, "package manager", "brew"],
      [{ kind: "na", title: "local" }, "not applicable", "local"],
    ];
    for (const [state, text, title] of cases) {
      const el = within(badge(state), text);
      if (title === null) expect(el.getAttribute("title")).toBeNull();
      else expect(el.getAttribute("title")).toBe(title);
      cleanup();
    }
  });

  it("renders nothing for null", () => {
    expect(badge(null).textContent).toBe("");
  });
});

function within(container: HTMLElement, text: string): HTMLElement {
  const el = screen.getByText(text);
  expect(container.contains(el)).toBe(true);
  return el.closest("[title]") as HTMLElement ?? el;
}
