/**
 * Preferences ▸ Advanced ▸ Reset all on the desktop: what lets other devices
 * and apps in goes back to its default too, whether or not its row is showing.
 */
import { describe, it, expect, vi } from "../bun-test";

vi.mock("@/lib/platform", () => ({ isTauri: true, isMac: false, modKey: "Ctrl" }));
vi.mock("@/stores/confirmStore", () => ({ confirmDialog: async () => true }));

const { confirmAndResetAll } = await import("@/lib/settings/reset");
const { useManagedWorkerStore } = await import("@/stores/managedWorkerStore");
const { useAiConnectorStore } = await import("@/stores/aiConnectorStore");
const { enabledLevels } = await import("@/automation/levels");

describe("Reset all preferences", () => {
  it("puts back who can reach this computer, and what AI agents may do while they're off", async () => {
    useManagedWorkerStore.setState({ networkScope: "remote" });
    const levels = useAiConnectorStore.getInitialState().levels;
    useAiConnectorStore.setState({ enabled: false });
    useAiConnectorStore.getState().setLevel("edit", true);
    expect(enabledLevels(useAiConnectorStore.getState().levels).has("edit")).toBe(true);

    await confirmAndResetAll();

    expect(useManagedWorkerStore.getState().networkScope).toBe("local");
    expect([...enabledLevels(useAiConnectorStore.getState().levels)].sort()).toEqual([...enabledLevels(levels)].sort());
  });
});
