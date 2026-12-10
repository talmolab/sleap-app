/** Tests for the window-title formatter (PyQt setWindowTitle parity). */
import { describe, it, expect } from "../bun-test";
import { formatWindowTitle, untitledMediaTitle } from "@/hooks/useWindowTitle";

describe("formatWindowTitle", () => {
  it("shows app name only when no file is open", () => {
    expect(formatWindowTitle(null, false, "1.2.3")).toBe("SLEAP v1.2.3");
  });

  it("prefixes the filename when a file is open", () => {
    expect(formatWindowTitle("proj.slp", false, "1.2.3")).toBe(
      "proj.slp - SLEAP v1.2.3",
    );
  });

  it("adds a dirty marker when there are unsaved changes", () => {
    expect(formatWindowTitle("proj.slp", true, "1.2.3")).toBe(
      "proj.slp * - SLEAP v1.2.3",
    );
  });
});

describe("untitled media project title", () => {
  it("names the opened video without suggesting a saved file", () => {
    expect(untitledMediaTitle({ name: "clip.mp4", count: 1 })).toBe("Untitled (clip.mp4)");
    expect(untitledMediaTitle({ name: "clip.mp4", count: 3 })).toBe(
      "Untitled (clip.mp4 + 2 more)",
    );
    expect(formatWindowTitle(untitledMediaTitle({ name: "clip.mp4", count: 1 }), false, "1.2.3")).toBe(
      "Untitled (clip.mp4) - SLEAP v1.2.3",
    );
    // After the first edit, the usual dirty marker.
    expect(formatWindowTitle(untitledMediaTitle({ name: "clip.mp4", count: 1 }), true, "1.2.3")).toBe(
      "Untitled (clip.mp4) * - SLEAP v1.2.3",
    );
  });
});
