import { VideoMatcher, type Video } from "@talmolab/sleap-io.js";

/**
 * The path a video was recorded under: its source video's for a video embedded
 * in a `.pkg.slp`, else its own (the first frame's, for an image sequence).
 */
function recordedPath(video: Video): string {
  let root = video;
  for (let next = root.sourceVideo; next; next = next.sourceVideo) root = next;
  const f = root.filename;
  return Array.isArray(f) ? (f[0] ?? "") : f;
}

const pathParts = (video: Video) => recordedPath(video).replace(/\\/g, "/").split("/").filter(Boolean);

/**
 * Which project video an incoming video is: the one at the same path; else the
 * one sharing the shortest end of the path that no other project video shares
 * (`cam.mp4`, then `session2/cam.mp4`, …); else the one video with that
 * filename. Null when the filename is ambiguous and nothing else decides it, so
 * the video is added rather than merged onto the wrong one. Paths only: no
 * filesystem access, so it works the same in the browser and on desktop.
 */
export async function findProjectVideo(incoming: Video, candidates: readonly Video[]): Promise<Video | null> {
  for (const candidate of candidates) {
    if (candidate.matchesPath(incoming, true)) return candidate;
  }

  const incomingParts = pathParts(incoming);
  const candidateParts = candidates.map((c) => [c, pathParts(c)] as const);
  for (let depth = 1; depth <= incomingParts.length; depth++) {
    const tail = incomingParts.slice(-depth).join("/");
    const sharing = candidateParts.filter(([, parts]) => parts.length >= depth && parts.slice(-depth).join("/") === tail);
    if (sharing.length === 1) return sharing[0][0];
    if (sharing.length === 0) break;
  }

  // Filename, which also covers a `.pkg.slp` video known only by its source name.
  const named = candidates.filter((c) => c.matchesPath(incoming, false));
  return named.length === 1 ? named[0] : null;
}

/**
 * Video matcher for Merge into Project.
 *
 * Matching by filename alone takes the first project video with that name, so
 * with `session1/cam.mp4` and `session2/cam.mp4` in the project, labels for
 * either land on session 1. This uses {@link findProjectVideo} instead.
 */
export function mergeIntoProjectVideoMatcher(): VideoMatcher {
  // Method "auto" because sleap-io's `Labels.match` (the preview, and the
  // conflict review) only calls `findMatch` for it; other methods compare
  // pairs with `match`. Both are replaced, so sleap-io's own "auto" stages
  // (filesystem probes, pose comparison) never run.
  const matcher = new VideoMatcher("auto");
  matcher.findMatch = async (incoming, candidates) => findProjectVideo(incoming, candidates);
  matcher.match = async (candidate, incoming) => (await findProjectVideo(incoming, [candidate])) !== null;
  return matcher;
}

/**
 * Matchers for both the Merge into Project preview (`Labels.match`) and the
 * merge itself. Tracks match by name, so shared identities collapse instead of
 * duplicating.
 */
export function mergeIntoProjectMatchers() {
  return { video: mergeIntoProjectVideoMatcher(), track: "name" } as const;
}
