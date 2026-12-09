/**
 * Preferences ▸ Updates ▸ "Auto-update": defaults to letting you
 * know, and is saved like the update channel.
 */
import { describe, it, expect, beforeEach } from "../bun-test";
import { getSetting } from "@/lib/settings/registry";
import { usePreferencesStore } from "@/stores/preferencesStore";
import { useAppStore, PERSISTED_KEYS, PREFERENCES_STORAGE_KEY } from "@/stores/appStore";

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState(useAppStore.getInitialState());
});

describe("updates.appInstall", () => {
  it("is a desktop SLEAP setting that defaults to letting you know", () => {
    const def = getSetting("updates.appInstall");
    expect(def).toBeDefined();
    expect(def!.page).toBe("updates");
    expect(def!.section).toBe("SLEAP");
    expect(def!.platform).toBe("desktop");
    expect(def!.default).toBe("notify");
    expect(useAppStore.getState().appInstallMode).toBe("notify");
    expect(PERSISTED_KEYS).toContain("appInstallMode");
  });

  it("saves a change and reads it back", async () => {
    const err = await usePreferencesStore.getState().applySetting("updates.appInstall", "onQuit");
    expect(err).toBeNull();
    expect(useAppStore.getState().appInstallMode).toBe("onQuit");
    expect(getSetting("updates.appInstall")!.get!()).toBe("onQuit");
    const saved = JSON.parse(localStorage.getItem(PREFERENCES_STORAGE_KEY) as string).state;
    expect(saved.appInstallMode).toBe("onQuit");
  });
});
