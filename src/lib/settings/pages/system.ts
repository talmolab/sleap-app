/** Keyboard shortcuts, Connect & sharing, Updates & environment, Privacy & integrations, Advanced. */

import { createElement } from "react";
import { useAppStore } from "@/stores/appStore";
import { sanitizeOverrides } from "@/lib/shortcutEditing";
import type { ShortcutOverrides } from "@/lib/shortcuts";
import { ShortcutsEditor } from "@/components/preferences/ShortcutsEditor";
import { useConnectStore } from "@/stores/connectStore";
import { useManagedWorkerStore, type ManagedWorkerScope } from "@/stores/managedWorkerStore";
import { useAiConnectorStore } from "@/stores/aiConnectorStore";
import { AiAppsManager } from "@/components/panels/AiConnectorSection";
import { AI_APPS_IN_ENVIRONMENT } from "@/automation/levels";
import { LEVELS, enabledLevels, type Level } from "@/automation/levels";
import { usageDataEnabled } from "@/lib/analytics/consent";
import { DEVICE_NAME_MAX } from "@/lib/protocolV1/deviceName";
import { openPreferencesDirectory } from "@/lib/menu/menuActions";
import { appSetting, storeSetting } from "../adapters";
import { PREFERENCES_FOLDER } from "../preferencesFile";
import { confirmAndResetAll } from "../reset";
import { exportPreferences, importPreferences } from "../transfer";
import type { SettingDef } from "../types";

const onOff = (v: unknown) => (v ? "On" : "Off");

const customKeys = (v: unknown) => Object.keys((v as ShortcutOverrides | undefined) ?? {}).length;

export const SHORTCUT_SETTINGS: SettingDef[] = [
  {
    // The whole editor is one setting (the user's overrides), so each rebind
    // is one undo step and the page's reset puts every key back.
    id: "shortcuts.keys", // = SHORTCUTS_SETTING_ID (not imported: a module cycle would leave it undefined here)
    page: "shortcuts",
    label: "Shortcut keys",
    description: "Click a key, then press the new one. Esc cancels.",
    docs: "reference/shortcuts#changing-shortcuts",
    alsoIn: "Help ▸ Keyboard Shortcuts…",
    aliases: ["keys", "hotkeys", "keybindings", "rebind", "shortcuts.yaml", "keyboard shortcuts"],
    control: { kind: "custom", render: () => createElement(ShortcutsEditor) },
    format: (v) => {
      const n = customKeys(v);
      return n === 0 ? "Defaults" : `${n} changed`;
    },
    // Whatever writes it (the editor, an imported preferences file), keys
    // go through the same check as on load: unknown actions and bad keys go.
    ...appSetting("shortcutOverrides", {
      write: (v) => useAppStore.getState().set("shortcutOverrides", sanitizeOverrides(v)),
    }),
  },
];

const SCOPES: { value: ManagedWorkerScope; label: string }[] = [
  { value: "local", label: "This computer only (or SSH)" },
  { value: "lan", label: "Local network or VPN" },
  { value: "remote", label: "Anywhere, through the relay" },
];
const SCOPE_RANK: Record<ManagedWorkerScope, number> = { local: 0, lan: 1, remote: 2 };

export const CONNECT_SETTINGS: SettingDef[] = [
  {
    id: "connect.deviceName",
    page: "connect",
    section: "This device",
    label: "Device name",
    description: "How this device appears in a worker's list of devices.",
    docs: "guides/remote-compute#the-connect-window",
    alsoIn: "Connect ▸ Devices with access",
    aliases: ["computer name", "rename"],
    control: { kind: "text", placeholder: "This computer's name", maxLength: DEVICE_NAME_MAX },
    validate: (v) => {
      const s = String(v ?? "").trim();
      if (!s) return "Enter a name.";
      if (s.length > DEVICE_NAME_MAX) return `Use ${DEVICE_NAME_MAX} characters or fewer.`;
      return null;
    },
    resettable: false,
    default: "",
    get: () => useConnectStore.getState().deviceName ?? "",
    set: (v: unknown) => useConnectStore.getState().setDeviceName(String(v)),
    subscribe: (cb: () => void) => {
      let prev = useConnectStore.getState().deviceName;
      return useConnectStore.subscribe((s) => {
        if (s.deviceName !== prev) {
          prev = s.deviceName;
          cb();
        }
      });
    },
  } as SettingDef,
  {
    id: "connect.networkScope",
    page: "connect",
    section: "Sharing this computer",
    label: "Who can reach this computer",
    description: "Network access for this computer's worker when you share it.",
    docs: "guides/remote-compute#sharing-this-computer-desktop-app",
    alsoIn: "Predict ▸ Connect… ▸ This Computer",
    aliases: ["network access", "share this computer", "lan", "relay"],
    platform: "desktop",
    apply: "nextRun",
    applyNote: "The next time this computer starts sharing.",
    control: { kind: "select", options: SCOPES },
    format: (v) => SCOPES.find((s) => s.value === v)?.label ?? String(v),
    confirm: (next, prev) =>
      SCOPE_RANK[next as ManagedWorkerScope] > SCOPE_RANK[prev as ManagedWorkerScope]
        ? next === "remote"
          ? "Any device you pair with, anywhere, will be able to run jobs here and read your shared folders."
          : "Devices you pair with on your network or VPN will be able to run jobs here and read your shared folders."
        : null,
    ...storeSetting(useManagedWorkerStore, "networkScope", (v) => useManagedWorkerStore.getState().setNetworkScope(v), "sleap-managed-worker"),
  },
  {
    id: "connect.closeToTray",
    page: "connect",
    section: "Sharing this computer",
    label: "Keep sharing after the window closes",
    description: "The worker keeps running from the menu bar or system tray.",
    docs: "guides/remote-compute#sharing-this-computer-desktop-app",
    alsoIn: "Predict ▸ Connect… ▸ This Computer",
    aliases: ["tray", "menu bar", "background"],
    platform: "desktop",
    control: { kind: "toggle" },
    format: onOff,
    ...storeSetting(useManagedWorkerStore, "closeToTray", (v) => useManagedWorkerStore.getState().setCloseToTray(v), "sleap-managed-worker"),
  },
];

export { UPDATE_SETTINGS } from "./updates";

/** One line each for the Preferences rows (the Environment panel's wording runs longer). */
const AI_LEVEL_DESCRIPTIONS: Partial<Record<Level, string>> = {
  suggest: "Propose changes. Nothing changes until you accept them.",
  navigate: "Move your view: frames, instances, panels, Label QC and recent projects.",
  edit: "Change labels directly. Each change is one Undo step named after the agent.",
  jobs: "Train, predict and save on this computer. SLEAP asks you before each one.",
};

export const PRIVACY_SETTINGS: SettingDef[] = [
  {
    id: "privacy.shareUsageData",
    page: "privacy",
    label: "Share usage data",
    description: "Anonymous feature counts and errors. Never file names, paths or anything you typed.",
    docs: "usage-data#turning-it-off",
    alsoIn: "Help ▸ Share Usage Data",
    aliases: ["analytics", "telemetry", "tracking"],
    resettable: false,
    control: { kind: "toggle" },
    format: onOff,
    ...(() => {
      const b = appSetting("shareUsageData");
      return {
        ...b,
        default: true,
        get: () => usageDataEnabled(useAppStore.getState().shareUsageData),
        set: (v: boolean) => {
          const s = useAppStore.getState();
          s.set("shareUsageData", v);
          s.set("usageDataNoticeSeen", true);
        },
      };
    })(),
  } as SettingDef,
  {
    id: "privacy.aiConnector",
    page: "privacy",
    label: "Allow AI agents to control SLEAP",
    description: "Lets AI agents on this computer work with the open project, as far as the levels below allow.",
    docs: "installation#ai-agents",
    aliases: ["claude", "mcp", "assistant", "connector", "ai apps", "ai agents"],
    platform: "desktop",
    control: { kind: "toggle" },
    format: onOff,
    confirm: (next) =>
      next
        ? "AI agents on this computer will be able to see the open project (videos, labels, predictions, QC flags) and do what the levels below allow. Each agent asks once before its first use."
        : null,
    ...storeSetting(useAiConnectorStore, "enabled", (v) => useAiConnectorStore.getState().setEnabled(v), "sleap-ai-connector"),
  },
  {
    id: "privacy.aiApps",
    page: "privacy",
    label: "AI agents",
    description: "Connect an AI agent, review what it suggested, and revoke agents you allowed.",
    docs: "installation#ai-agents",
    alsoIn: AI_APPS_IN_ENVIRONMENT,
    aliases: ["claude", "mcp", "connect an ai app", "connect an ai agent", "allowed apps", "ai apps", "revoke", "cursor", "codex"],
    platform: "desktop",
    control: { kind: "custom", render: () => createElement(AiAppsManager) },
  },
  // What AI agents may do (automation/levels.ts). Look is always on, so it has
  // no row. Shown once AI agents are allowed. Only here: the Environment
  // panel leaves them out, since they all start on.
  ...LEVELS.filter((l) => l.ready && !l.locked).map(
    (l): SettingDef => ({
      id: `privacy.aiLevel.${l.id}`,
      page: "privacy",
      section: "What AI agents may do",
      label: l.label,
      description: AI_LEVEL_DESCRIPTIONS[l.id] ?? l.description,
      docs: "installation#ai-agents",
      aliases: ["ai apps", "ai agents", "mcp", "claude", "permission", "level"],
      platform: "desktop",
      control: { kind: "toggle" },
      format: onOff,
      hidden: () => !useAiConnectorStore.getState().enabled,
      confirm: (next) =>
        next && (l.id === "edit" || l.id === "jobs")
          ? l.id === "edit"
            ? "AI agents will be able to change labels directly, without a suggestion to accept first. Each change can be undone."
            : "AI agents will be able to start training, prediction and saving on this computer. SLEAP still asks you before each one."
          : null,
      default: l.defaultOn,
      get: () => enabledLevels(useAiConnectorStore.getState().levels).has(l.id),
      set: (v: boolean) => useAiConnectorStore.getState().setLevel(l.id, v),
      subscribe: (cb: () => void) => {
        let prev = useAiConnectorStore.getState().levels;
        return useAiConnectorStore.subscribe((st) => {
          if (st.levels !== prev) {
            prev = st.levels;
            cb();
          }
        });
      },
      persisted: { storageKey: "sleap-ai-connector", path: "levels", live: () => useAiConnectorStore.getState().levels },
    }),
  ),
];

export const ADVANCED_SETTINGS: SettingDef[] = [
  {
    id: "advanced.openFolder",
    page: "advanced",
    label: "Preferences folder",
    description: `Opens ${PREFERENCES_FOLDER}, which keeps a backup copy of these preferences.`,
    docs: "guides/saving#where-preferences-live",
    aliases: ["open preferences directory", "caches", "drafts"],
    platform: "desktop",
    control: { kind: "action", buttonLabel: "Open folder", run: () => openPreferencesDirectory() },
  },
  {
    id: "advanced.exportPreferences",
    page: "advanced",
    label: "Export preferences",
    description: "Saves your preferences to a file. Never sign-ins, recent files or projects.",
    docs: "guides/saving#where-preferences-live",
    aliases: ["backup", "save settings", "copy settings", "json", "transfer"],
    control: { kind: "action", buttonLabel: "Export…", run: () => void exportPreferences() },
  },
  {
    id: "advanced.importPreferences",
    page: "advanced",
    label: "Import preferences",
    description: "Loads preferences from an exported file. Lists what will change first.",
    docs: "guides/saving#where-preferences-live",
    aliases: ["restore", "load settings", "copy settings", "json", "transfer"],
    control: { kind: "action", buttonLabel: "Import…", run: () => void importPreferences() },
  },
  {
    id: "advanced.resetAll",
    page: "advanced",
    label: "Reset all preferences",
    description: "Puts every preference back to its default. Lists what will change first.",
    docs: "guides/preferences#resetting",
    aliases: ["restore defaults", "factory", "reset preferences to defaults"],
    control: { kind: "action", buttonLabel: "Reset…", run: () => void confirmAndResetAll() },
  },
];
