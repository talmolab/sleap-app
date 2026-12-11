/**
 * The SLEAP App row when the app can't read its own version.
 *
 * Why: check_update compares against the running build on the native side, so
 * a failed getVersion() says nothing about updates. The row used to drop its
 * check state (and the Retry with it) whenever the version was missing, so a
 * failed check looked like no check at all.
 */
import { describe, it, expect, vi } from "../bun-test";
import { render, screen, waitFor } from "@testing-library/react";

// Behave like the packaged app (see environmentPanelCheckFailure.test.tsx):
// a local build reports a failed check as "not applicable" instead.
process.env.DEV = "";

vi.mock("@/platform/index", () => ({ isTauri: true }));
vi.mock("@tauri-apps/api/app", () => ({
  getVersion: async () => {
    throw new Error("no version");
  },
}));
vi.mock("@/lib/updateCheckCache", () => ({
  checkUpdateCached: async () => {
    throw new Error("network down");
  },
}));

describe("AppUpdateSection without a version", () => {
  it("still shows a failed check and its Retry", async () => {
    const { AppUpdateSection } = await import("@/components/panels/EnvironmentPanel");
    render(<AppUpdateSection />);
    await waitFor(() => expect(screen.getByText("Check failed")).toBeInTheDocument());
    expect(screen.getByText("Check failed").getAttribute("title")).toBe("network down");
    expect(screen.getByText("Retry")).toBeInTheDocument();
    expect(screen.getAllByText("Unknown").length).toBeGreaterThanOrEqual(1);
  });
});
