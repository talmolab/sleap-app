/**
 * What a drag is for, from the dragged NAMES only (nothing is read while the
 * pointer moves): the window catcher shows for .slp, media and possible image
 * folders; the Videos box lights up for media and folders.
 */
import { describe, it, expect } from "../bun-test";
import { mayBeFolder, videoBoxAcceptsPaths, windowAcceptsPaths } from "@/lib/dropTargets";

describe("dropTargets", () => {
  it("treats an extensionless name as a possible folder", () => {
    expect(mayBeFolder("/data/frames")).toBe(true);
    expect(mayBeFolder("C:\\data\\frames\\")).toBe(true);
    expect(mayBeFolder("/m/250101_120000.centered_instance")).toBe(false);
    expect(mayBeFolder("/m/config.yaml")).toBe(false);
  });

  it("shows the window catcher only for something the window can use", () => {
    expect(windowAcceptsPaths(["/p/labels.slp"])).toBe(true);
    expect(windowAcceptsPaths(["/v/clip.mp4"])).toBe(true);
    expect(windowAcceptsPaths(["/v/frame.png"])).toBe(true);
    expect(windowAcceptsPaths(["/v/frames"])).toBe(true);
    expect(windowAcceptsPaths(["/m/training_config.yaml"])).toBe(false);
    expect(windowAcceptsPaths(["/m/best.ckpt", "/m/metrics.json"])).toBe(false);
    expect(windowAcceptsPaths(["/m/250101_120000.centered_instance"])).toBe(false);
  });

  it("lights the Videos box for media and folders, never a project", () => {
    expect(videoBoxAcceptsPaths(["/v/clip.mov"])).toBe(true);
    expect(videoBoxAcceptsPaths(["/v/frames"])).toBe(true);
    expect(videoBoxAcceptsPaths(["/p/labels.slp"])).toBe(false);
    expect(videoBoxAcceptsPaths(["/m/config.yaml"])).toBe(false);
  });
});
