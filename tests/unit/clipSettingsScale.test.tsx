/** Export Clips' output size: a plain Scale (%) with the pixel size it gives (no presets). */

import { describe, it, expect, afterEach } from "../bun-test";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { Video } from "@talmolab/sleap-io.js";
import { ClipSettings } from "@/components/dialogs/ClipSettings";
import type { ClipConfig } from "@/lib/videoExport";

function config(scale: number): ClipConfig {
  const video = new Video({ filename: "clip.mp4", openBackend: false, backendMetadata: { shape: [100, 480, 640, 1] } });
  return { video, include: true, start: 0, end: 99, fps: 30, scale, background: "original", includeUnlabeled: false };
}

function renderWith(scale: number, onScale: (s: number) => void = () => {}) {
  render(
    <ClipSettings
      config={config(scale)}
      onRange={() => {}}
      onFps={() => {}}
      onScale={onScale}
      onBackground={() => {}}
      onIncludeUnlabeled={() => {}}
    />
  );
}

afterEach(cleanup);

describe("ClipSettings scale", () => {
  it("has no presets", () => {
    renderWith(1);
    expect(screen.queryByLabelText("Preset")).toBeNull();
    expect(screen.queryByText(/Final|Draft|Preview/)).toBeNull();
  });

  it("shows full size by default, as a percentage with the pixel size", () => {
    renderWith(1);
    expect((screen.getByLabelText("Scale (%)") as HTMLInputElement).value).toBe("100");
    expect(screen.getByText("640 × 480 px")).toBeTruthy();
  });

  it("shows the size a smaller scale gives, and the source size", () => {
    renderWith(0.5);
    expect((screen.getByLabelText("Scale (%)") as HTMLInputElement).value).toBe("50");
    expect(screen.getByText("320 × 240 px (from 640 × 480)")).toBeTruthy();
  });

  it("commits a typed percentage as a scale factor", () => {
    let got = 0;
    renderWith(1, (s) => (got = s));
    fireEvent.change(screen.getByLabelText("Scale (%)"), { target: { value: "75" } });
    expect(got).toBe(0.75);
  });
});
