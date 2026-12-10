/**
 * The Dev channel's branches. SLEAP, sleap-nn and sleap-connect can each follow
 * a branch of their repository instead of a release.
 *
 * sleap-nn and sleap-connect are installed from the branch's newest commit, as
 * the source archive GitHub serves for it, so the user's computer doesn't need
 * Git. Naming the commit rather than the branch is what lets the app tell later
 * which commit is installed (`UvTool.commit`) and whether the branch has moved.
 *
 * SLEAP itself installs the build that `.github/workflows/build-dev.yml`
 * published for the branch, so only branches with one are listed (see
 * src-tauri/src/dev_branches.rs).
 */

import { sleapCmd } from "./sleapPlugin";

export const DEFAULT_DEV_BRANCH = "main";

/** A repository with a Dev channel. */
export type DevRepo = "sleap-app" | "sleap-nn" | "sleap-connect";

/** A branch and its newest commit (for sleap-app: the commit last built). */
export interface DevBranch {
  name: string;
  commit: string;
}

/** The branches `repo`'s Dev channel can install from, `main` first. Desktop only. */
export async function listDevBranches(repo: DevRepo): Promise<DevBranch[]> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<DevBranch[]>(sleapCmd("list_dev_branches"), { repo });
}

/** The commit at the tip of `branch` right now. Rejects when there is no such branch. */
export async function latestBranchCommit(repo: DevRepo, branch: string): Promise<string> {
  const hit = (await listDevBranches(repo)).find((b) => b.name === branch);
  if (!hit) {
    throw new Error(
      `${repo} has no branch named "${branch}". Choose another one in Preferences ▸ Updates & environment.`,
    );
  }
  return hit.commit;
}

/** The requirement that installs `pkg` as it is at `commit`. */
export function commitInstallSpec(
  pkg: "sleap-nn" | "sleap-connect",
  extras: readonly string[],
  commit: string,
): string {
  const extrasPart = extras.length > 0 ? `[${extras.join(",")}]` : "";
  return `${pkg}${extrasPart} @ https://github.com/talmolab/${pkg}/archive/${commit}.zip`;
}

export function shortCommit(commit: string): string {
  return commit.slice(0, 7);
}
