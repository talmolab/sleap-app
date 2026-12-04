/** Keyboard shortcuts, Connect & sharing, Updates & environment, Privacy & integrations, Advanced. */

import { useAppStore } from "@/stores/appStore";
import { useEnvironmentStore } from "@/stores/environmentStore";
import { useConnectStore } from "@/stores/connectStore";
import { useManagedWorkerStore, type ManagedWorkerScope } from "@/stores/managedWorkerStore";
import { useAiConnectorStore } from "@/stores/aiConnectorStore";
import { usageDataEnabled } from "@/lib/analytics/consent";
import { DEVICE_NAME_MAX } from "@/lib/protocolV1/deviceName";
import { openPreferencesDirectory } from "@/lib/menu/menuActions";
import { appSetting, storeSetting } from "../adapters";
import { confirmAndResetAll } from "../reset";
import { exportPreferences, importPreferences } from "../transfer";
import type { SettingDef } from "../types";

const onOff = (v: unknown) => (v ? "On" : "Off");

export const SHORTCUT_SETTINGS: SettingDef[] = [
  {
    id: "shortcuts.edit",
    page: "shortcuts",
    label: "Keyboard shortcuts",
    description: "Rebind keys, reset them, or import and export SLEAP 1.x's shortcuts.yaml.",
    docs: "reference/shortcuts#changing-shortcuts",
    alsoIn: "Help ▸ Keyboard Shortcuts…",
    aliases: ["keys", "hotkeys", "keybindings", "shortcuts.yaml"],
    control: {
      kind: "action",
      buttonLabel: "Edit shortcuts…",
      run: () => useAppStore.getState().setShortcutsDialogOpen(true),
    },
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

const APP_CHANNELS = [
  { value: "stable", label: "Stable" },
  { value: "latest", label: "Latest (includes pre-releases)" },
  { value: "dev", label: "Dev (built nightly from main)" },
];
const NN_CHANNELS = [
  { value: "stable", label: "Stable" },
  { value: "prerelease", label: "Pre-release" },
];

export const UPDATE_SETTINGS: SettingDef[] = [
  {
    id: "updates.appChannel",
    page: "updates",
    section: "SLEAP",
    label: "Update channel",
    description: "Which SLEAP releases are offered as updates. Help links follow it too.",
    docs: "installation#release-channels",
    alsoIn: "Environment panel",
    aliases: ["stable", "latest", "dev", "pre-release", "beta"],
    platform: "desktop",
    apply: "nextUpdateCheck",
    resettable: false,
    control: { kind: "select", options: APP_CHANNELS },
    format: (v) => APP_CHANNELS.find((c) => c.value === v)?.label ?? String(v),
    ...appSetting("updateChannel", { write: (v) => useAppStore.getState().setUpdateChannel(v) }),
  },
  {
    id: "updates.sleapNnChannel",
    page: "updates",
    section: "Training and inference",
    label: "sleap-nn channel",
    description: "Which sleap-nn releases are offered when you install or update it.",
    docs: "installation#keeping-sleap-nn-up-to-date",
    alsoIn: "Environment panel",
    platform: "desktop",
    apply: "nextUpdateCheck",
    control: { kind: "select", options: NN_CHANNELS },
    format: (v) => NN_CHANNELS.find((c) => c.value === v)?.label ?? String(v),
    ...storeSetting(useEnvironmentStore, "sleapNnChannel", (v) => useEnvironmentStore.getState().setSleapNnChannel(v), "sleap-app-environment"),
  },
  {
    id: "updates.python",
    page: "updates",
    section: "Training and inference",
    label: "Python interpreter",
    description: "The Python that runs training and inference on this computer.",
    docs: "installation#environment-setup",
    alsoIn: "Environment panel ▸ Interpreters and paths",
    aliases: ["python", "environment", "uv", "conda"],
    platform: "desktop",
    apply: "nextRun",
    control: {
      kind: "select",
      options: () => {
        const { interpreters, selectedPythonPath } = useEnvironmentStore.getState();
        const opts = interpreters
          .filter((p) => p.path)
          .map((p) => ({ value: p.path as string, label: `Python ${p.version} (${p.source})` }));
        if (selectedPythonPath && !opts.some((o) => o.value === selectedPythonPath)) {
          opts.unshift({ value: selectedPythonPath, label: selectedPythonPath });
        }
        return opts;
      },
    },
    hidden: () => useEnvironmentStore.getState().interpreters.length === 0 && !useEnvironmentStore.getState().selectedPythonPath,
    resettable: false,
    ...(() => {
      const b = storeSetting(useEnvironmentStore, "selectedPythonPath", (v) => {
        if (v) return useEnvironmentStore.getState().selectPython(v);
      }, "sleap-app-environment");
      return { ...b, get: () => b.get() ?? "", default: "" };
    })(),
  } as SettingDef,
];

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
    label: "Allow AI apps to control SLEAP",
    description: "Lets AI apps you approve read and change the open project on this computer.",
    alsoIn: "Environment panel ▸ AI apps",
    aliases: ["claude", "mcp", "assistant", "connector"],
    platform: "desktop",
    control: { kind: "toggle" },
    format: onOff,
    confirm: (next) =>
      next
        ? "AI apps you approve will be able to read and change the open project and run SLEAP commands. Each app still asks once before its first use."
        : null,
    ...storeSetting(useAiConnectorStore, "enabled", (v) => useAiConnectorStore.getState().setEnabled(v), "sleap-ai-connector"),
  },
];

export const ADVANCED_SETTINGS: SettingDef[] = [
  {
    id: "advanced.openFolder",
    page: "advanced",
    label: "Preferences folder",
    description: "Opens the folder with SLEAP's caches and drafts in your file manager.",
    docs: "guides/saving#where-preferences-live",
    alsoIn: "File ▸ Open Preferences Directory…",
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
    docs: "guides/saving#where-preferences-live",
    alsoIn: "File ▸ Reset Preferences to Defaults…",
    aliases: ["restore defaults", "factory"],
    control: { kind: "action", buttonLabel: "Reset…", run: () => void confirmAndResetAll() },
  },
];
