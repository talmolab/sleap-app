/**
 * Round-trip unit tests for embedded-image `.pkg.slp` uploads to SLEAP Share:
 * - `prepareUploadPayloads` (mode: `"package"`) on external continuous RGB & grayscale videos (PNG + JPEG)
 * - Re-packaging an already-embedded PNG `.pkg.slp` as JPEG (both synthetic and real fixture)
 * - Mixed projects (already-embedded video + external continuous video)
 * - Unembeddable external video detection (`countUnembeddableVideos`, `unembeddedFramesWarning`)
 * - Smart defaults (`defaultMode`, `defaultPackageLevel`, `isRemoteSource`, `hasPngEmbedded`)
 * - Pure live size estimator (`estimateEmbeddedPackageBytes`)
 */

import { describe, it, expect, beforeEach, afterAll } from "../bun-test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as sio from "@talmolab/sleap-io.js";
import {
  Instance,
  LabeledFrame,
  Labels,
  PredictedInstance,
  Skeleton,
  Video,
  loadSlp,
  type VideoBackend,
  type VideoFrame,
} from "@talmolab/sleap-io.js";
import { useAppStore } from "@/stores/appStore";
import { useSleapShareStore } from "@/stores/sleapShareStore";
import {
  countUnembeddableVideos,
  estimateEmbeddedPackageBytes,
  inspectProjectForUpload,
  prepareUploadPayloads,
} from "@/lib/sleapShare/prepareUpload";

const HAS_JPEG = (
  ((sio as unknown as { EMBED_IMAGE_FORMATS?: readonly string[] }).EMBED_IMAGE_FORMATS) ?? []
).includes("jpg");

const W = 64;
const H = 48;

const pixelVal = (idx: number, x: number, y: number, c: number) =>
  Math.min(255, 16 + x * 3 + y * 2 + c * 35 + idx * 7);

function makeContinuousBackend(n: number, channels: 1 | 3, name?: string): VideoBackend {
  return {
    filename: name ?? (channels === 1 ? "gray.mp4" : "clip.mp4"),
    shape: [n, H, W, channels],
    fps: 30,
    async getFrame(idx: number): Promise<VideoFrame | null> {
      if (idx < 0 || idx >= n) return null;
      if (channels === 1) {
        const data = new Uint8Array(W * H);
        for (let y = 0; y < H; y++) {
          for (let x = 0; x < W; x++) data[y * W + x] = pixelVal(idx, x, y, 0);
        }
        return { data, width: W, height: H, channels: 1 } as never;
      }
      const data = new Uint8ClampedArray(W * H * 4);
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const o = (y * W + x) * 4;
          for (let c = 0; c < 3; c++) data[o + c] = pixelVal(idx, x, y, c);
          data[o + 3] = 255;
        }
      }
      return { data, width: W, height: H } as never;
    },
    close() {},
  } as unknown as VideoBackend;
}

function makeLabels(video: Video, frames: number[], predictedOnly = false): Labels {
  const skeleton = new Skeleton({ nodes: ["head", "tail"] });
  const labeledFrames = frames.map(
    (frameIdx) =>
      new LabeledFrame({
        video,
        frameIdx,
        instances: [
          predictedOnly
            ? new PredictedInstance({ points: { head: [10, 12], tail: [20, 22] }, skeleton })
            : new Instance({ points: { head: [10, 12], tail: [20, 22] }, skeleton }),
        ],
      })
  );
  return new Labels({ labeledFrames, videos: [video], skeletons: [skeleton] });
}

const tmp = mkdtempSync(join(tmpdir(), "sleap-share-pkg-upload-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
let fileCounter = 0;

async function readBackBlob(blob: Blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const outPath = join(tmp, `pkg_${fileCounter++}.pkg.slp`);
  writeFileSync(outPath, bytes);
  const labels = await loadSlp(outPath);
  return { bytes, labels };
}

beforeEach(() => {
  useSleapShareStore.setState({
    activeShareSource: null,
    activeRemoteUrl: null,
    activeRemoteHeaders: null,
  });
  useAppStore.setState({
    labels: null,
    filename: null,
    projectPath: null,
    projectFile: null,
    projectFileHandle: null,
    hasChanges: false,
    pendingExport: false,
  });
});

describe("estimateEmbeddedPackageBytes", () => {
  it("scales monotonically with JPEG quality, stays smaller than PNG, and differentiates grayscale vs RGB", () => {
    const colorVid = new Video({ filename: "color.mp4", backend: makeContinuousBackend(20, 3) });
    const grayVid = new Video({ filename: "gray.mp4", backend: makeContinuousBackend(20, 1) });
    const colorLabels = makeLabels(colorVid, [0, 2, 4, 6, 8]);
    const grayLabels = makeLabels(grayVid, [0, 2, 4, 6, 8]);

    const colorPng = estimateEmbeddedPackageBytes(colorLabels, "user", { format: "png", quality: 95 });
    const colorJpg95 = estimateEmbeddedPackageBytes(colorLabels, "user", { format: "jpg", quality: 95 });
    const colorJpg85 = estimateEmbeddedPackageBytes(colorLabels, "user", { format: "jpg", quality: 85 });
    const colorJpg60 = estimateEmbeddedPackageBytes(colorLabels, "user", { format: "jpg", quality: 60 });
    const grayPng = estimateEmbeddedPackageBytes(grayLabels, "user", { format: "png", quality: 95 });
    const grayJpg85 = estimateEmbeddedPackageBytes(grayLabels, "user", { format: "jpg", quality: 85 });

    expect(colorPng.frameCount).toBe(5);
    expect(colorPng.unknownShapeCount).toBe(0);
    expect(colorJpg60.estimatedBytes).toBeLessThan(colorJpg85.estimatedBytes);
    expect(colorJpg85.estimatedBytes).toBeLessThan(colorJpg95.estimatedBytes);
    expect(colorJpg95.estimatedBytes).toBeLessThan(colorPng.estimatedBytes);
    expect(grayPng.estimatedBytes).toBeLessThan(colorPng.estimatedBytes);
    expect(grayJpg85.estimatedBytes).toBeLessThan(colorJpg85.estimatedBytes);
  });

  it("handles 0 frames and unknown video shapes safely", () => {
    const unknownVid = new Video({ filename: "missing.mp4" });
    const labels = makeLabels(unknownVid, [1, 2]);
    const est = estimateEmbeddedPackageBytes(labels, "user");
    expect(est.frameCount).toBe(2);
    expect(est.unknownShapeCount).toBe(1);
    expect(est.estimatedBytes).toBeGreaterThan(64 * 1024);

    const empty = makeLabels(unknownVid, []);
    const emptyEst = estimateEmbeddedPackageBytes(empty, "user");
    expect(emptyEst.frameCount).toBe(0);
    expect(emptyEst.estimatedBytes).toBe(64 * 1024);
  });
});

describe("countUnembeddableVideos", () => {
  it("flags missing external videos while ignoring desktop lazyPath and embedded videos", () => {
    const missingVid = new Video({ filename: "missing.mp4" });
    const lazyVid = new Video({ filename: "lazy.mp4" });
    (lazyVid.backendMetadata as Record<string, unknown>).lazyPath = "/local/lazy.mp4";
    const openVid = new Video({ filename: "open.mp4", backend: makeContinuousBackend(5, 3) });

    const skeleton = new Skeleton({ nodes: ["A"] });
    const labels = new Labels({
      videos: [missingVid, lazyVid, openVid],
      skeletons: [skeleton],
      labeledFrames: [
        new LabeledFrame({
          video: missingVid,
          frameIdx: 0,
          instances: [new Instance({ points: { A: [1, 2] }, skeleton })],
        }),
        new LabeledFrame({
          video: lazyVid,
          frameIdx: 0,
          instances: [new Instance({ points: { A: [1, 2] }, skeleton })],
        }),
        new LabeledFrame({
          video: openVid,
          frameIdx: 0,
          instances: [new Instance({ points: { A: [1, 2] }, skeleton })],
        }),
      ],
    });

    // Only `missingVid` lacks both an open backend and a lazyPath.
    expect(countUnembeddableVideos(labels, "user")).toBe(1);
  });
});

describe("inspectProjectForUpload & prepareUploadPayloads (.pkg.slp)", () => {
  it("defaults predictions-only external projects to package mode at level 'full'", async () => {
    const vid = new Video({ filename: "pred.mp4", backend: makeContinuousBackend(10, 3) });
    const labels = makeLabels(vid, [1, 3, 5], true);
    useAppStore.setState({ labels, filename: "predictions.slp" });

    const summary = await inspectProjectForUpload();
    expect(summary).not.toBeNull();
    expect(summary!.allEmbedded).toBe(false);
    expect(summary!.defaultMode).toBe("package");
    expect(summary!.defaultPackageLevel).toBe("full");
  });

  it("embeds continuous RGB video frames as PNG and JPEG and reads back cleanly", async () => {
    const vid = new Video({ filename: "clip.mp4", backend: makeContinuousBackend(10, 3) });
    const labels = makeLabels(vid, [1, 4, 7]);
    useAppStore.setState({ labels, filename: "session.slp" });

    const summary = (await inspectProjectForUpload())!;
    expect(summary.defaultMode).toBe("package");
    expect(summary.defaultPackageLevel).toBe("training");

    // 1. PNG package
    const pngPrepared = await prepareUploadPayloads(summary, {
      mode: "package",
      packageLevel: "user",
      image: { format: "png", quality: 95 },
    });
    try {
      expect(pngPrepared.unembeddedFramesWarning).toBe(false);
      expect(pngPrepared.payloads).toHaveLength(1);
      expect(pngPrepared.payloads[0].filename).toBe("session.pkg.slp");
      expect(pngPrepared.payloads[0].kind).toBe("blob");
      const pngBlob = (pngPrepared.payloads[0] as { kind: "blob"; blob: Blob }).blob;
      const { labels: backPng } = await readBackBlob(pngBlob);
      expect(backPng.videos[0].hasEmbeddedImages).toBe(true);
      const bPng = backPng.videos[0].backend as unknown as {
        embeddedFormat: string;
        getFrameBuffer: (i: number) => Promise<Uint8Array | null>;
      };
      expect(bPng.embeddedFormat).toBe("png");
      expect(backPng.labeledFrames.map((f) => f.frameIdx)).toEqual([1, 4, 7]);
      const frame1 = (await bPng.getFrameBuffer(1))!;
      expect([frame1[0], frame1[1], frame1[2], frame1[3]]).toEqual([0x89, 0x50, 0x4e, 0x47]);

      if (HAS_JPEG) {
        // 2. JPEG package
        const jpgPrepared = await prepareUploadPayloads(summary, {
          mode: "package",
          packageLevel: "user",
          image: { format: "jpg", quality: 80 },
        });
        try {
          expect(jpgPrepared.unembeddedFramesWarning).toBe(false);
          const jpgBlob = (jpgPrepared.payloads[0] as { kind: "blob"; blob: Blob }).blob;
          const { labels: backJpg } = await readBackBlob(jpgBlob);
          expect(backJpg.videos[0].hasEmbeddedImages).toBe(true);
          const bJpg = backJpg.videos[0].backend as unknown as {
            embeddedFormat: string;
            getFrameBuffer: (i: number) => Promise<Uint8Array | null>;
          };
          expect(bJpg.embeddedFormat).toBe("jpg");
          const jpgFrame1 = (await bJpg.getFrameBuffer(1))!;
          expect([jpgFrame1[0], jpgFrame1[1]]).toEqual([0xff, 0xd8]);
          expect(jpgPrepared.totalBytes).toBeLessThan(pngPrepared.totalBytes);
        } finally {
          await jpgPrepared.cleanup();
        }
      }
    } finally {
      await pngPrepared.cleanup();
    }
  });

  it.skipIf(!HAS_JPEG)(
    "re-packages an already-embedded PNG .pkg.slp fixture as JPEG and marks remote provenance",
    async () => {
      const fixtureBytes = readFileSync("tests/fixtures/embedded_source.pkg.slp");
      const fixturePath = join(tmp, "source_copy.pkg.slp");
      writeFileSync(fixturePath, fixtureBytes);
      const pkgLabels = await loadSlp(fixturePath);

      useAppStore.setState({ labels: pkgLabels, filename: "embedded_source.pkg.slp" });
      useSleapShareStore.setState({
        activeRemoteUrl: "https://slp.sh/abc123/labels.slp",
      });

      const summary = (await inspectProjectForUpload())!;
      expect(summary.allEmbedded).toBe(true);
      expect(summary.hasPngEmbedded).toBe(true);
      expect(summary.isRemoteSource).toBe(true);
      expect(summary.canReuseExistingFile).toBe(false);
      expect(summary.defaultMode).toBe("embedded_existing");
      expect(summary.defaultPackageLevel).toBe("full");

      const repacked = await prepareUploadPayloads(summary, {
        mode: "package",
        packageLevel: "full",
        image: { format: "jpg", quality: 80 },
      });
      try {
        expect(repacked.unembeddedFramesWarning).toBe(false);
        expect(repacked.payloads[0].filename).toBe("embedded_source.pkg.slp");
        const blob = (repacked.payloads[0] as { kind: "blob"; blob: Blob }).blob;
        const { labels: back } = await readBackBlob(blob);
        expect(back.videos).toHaveLength(2);
        for (const v of back.videos) {
          expect(v.hasEmbeddedImages).toBe(true);
          const b = v.backend as unknown as { embeddedFormat: string };
          expect(b.embeddedFormat).toBe("jpg");
        }
      } finally {
        await repacked.cleanup();
      }
    }
  );

  it("embeds mixed projects (already-embedded + external continuous video) in one pass", async () => {
    const extVid = new Video({ filename: "ext.mp4", backend: makeContinuousBackend(8, 3) });
    const seedLabels = makeLabels(extVid, [1, 3]);
    useAppStore.setState({ labels: seedLabels, filename: "seed.slp" });
    const seedSummary = (await inspectProjectForUpload())!;
    const seedPkg = await prepareUploadPayloads(seedSummary, {
      mode: "package",
      packageLevel: "user",
    });
    const { labels: embeddedSeed } = await readBackBlob(
      (seedPkg.payloads[0] as { kind: "blob"; blob: Blob }).blob
    );
    await seedPkg.cleanup();

    const embeddedVid = embeddedSeed.videos[0];
    const continuousVid = new Video({
      filename: "cam2.mp4",
      backend: makeContinuousBackend(8, 1, "cam2.mp4"),
    });
    const skel = embeddedSeed.skeletons[0];
    const mixedLabels = new Labels({
      videos: [embeddedVid, continuousVid],
      skeletons: [skel],
      labeledFrames: [
        ...embeddedSeed.labeledFrames,
        new LabeledFrame({
          video: continuousVid,
          frameIdx: 2,
          instances: [new Instance({ points: { head: [5, 6], tail: [9, 10] }, skeleton: skel })],
        }),
      ],
    });

    useAppStore.setState({ labels: mixedLabels, filename: "mixed.slp" });
    const mixedSummary = (await inspectProjectForUpload())!;
    expect(mixedSummary.allEmbedded).toBe(false);
    expect(mixedSummary.hasEmbeddedAny).toBe(true);

    const prepared = await prepareUploadPayloads(mixedSummary, {
      mode: "package",
      packageLevel: "user",
    });
    try {
      expect(prepared.unembeddedFramesWarning).toBe(false);
      const { labels: back } = await readBackBlob(
        (prepared.payloads[0] as { kind: "blob"; blob: Blob }).blob
      );
      expect(back.videos).toHaveLength(2);
      expect(back.videos.every((v) => v.hasEmbeddedImages)).toBe(true);
    } finally {
      await prepared.cleanup();
    }
  });

  it("sets unembeddedFramesWarning when an external video has no readable decoder", async () => {
    const missingVid = new Video({ filename: "unloaded.mp4" });
    const labels = makeLabels(missingVid, [0, 2]);
    useAppStore.setState({ labels, filename: "missing.slp" });

    const summary = (await inspectProjectForUpload())!;
    const prepared = await prepareUploadPayloads(summary, {
      mode: "package",
      packageLevel: "user",
    });
    try {
      expect(prepared.unembeddedFramesWarning).toBe(true);
    } finally {
      await prepared.cleanup();
    }
  });
});
