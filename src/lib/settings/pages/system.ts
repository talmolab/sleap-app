/** Keyboard shortcuts, Connect & sharing, Updates & environment, Privacy & integrations, Advanced. */

import { createElement } from "react";
import { useAppStore } from "@/stores/appStore";
import { sanitizeOverrides } from "@/lib/shortcutEditing";
import type { ShortcutOverrides } from "@/lib/shortcuts";
import { ShortcutsEditor } from "@/components/preferences/ShortcutsEditor";
import { useEnvironmentStore } from "@/stores/environmentStore";
import { useConnectStore } from "@/stores/connectStore";
import { useManagedWorkerStore, type ManagedWorkerScope } from "@/stores/managedWorkerStore";
import { useAiConnectorStore } from "@/stores/aiConnectorStore";
import { AiAppsManager } from "@/components/panels/AiConnectorSection";
import { AI_APPS_IN_ENVIRONMENT } from "@/automation/levels";
import { usePreferencesStore } from "@/stores/preferencesStore";
import { LEVELS, enabledLevels, type Level } from "@/automation/levels";
import { usageDataEnabled } from "@/lib/analytics/consent";
import type { DevRepo } from "@/lib/devBranch";
import { isPythonVersionCompatible } from "@/lib/sleapNnVersion";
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

const APP_CHANNELS = [
  { value: "stable", label: "Stable" },
  { value: "latest", label: "Latest (includes pre-releases)" },
  { value: "dev", label: "Dev (a branch)" },
];
// Neither installs while SLEAP is open: see appUpdateStore.ts.
const APP_INSTALL_MODES = [
  { value: "notify", label: "Off — just tell me" },
  { value: "onQuit", label: "Install when I quit" },
];
const NN_CHANNELS = [
  { value: "stable", label: "Stable" },
  { value: "prerelease", label: "Latest (includes pre-releases)" },
  { value: "dev", label: "Dev (a branch)" },
];
// No "stable": see SleapConnectChannel.
const CONNECT_CHANNELS = [
  { value: "latest", label: "Latest (includes pre-releases)" },
  { value: "dev", label: "Dev (a branch)" },
];

const appUpdateLock = () =>
  usePreferencesStore.getState().appUpdateInstalling ? "SLEAP is installing an update. Wait for it to finish." : null;
const installLock = () =>
  useEnvironmentStore.getState().installStatus === "installing" ? "An install is running. Wait for it to finish." : null;

/** The parts every branch row shares: the list of branches, and what to say when there's a problem with it. */
function branchRow(repo: DevRepo, current: () => string) {
  return {
    control: {
      kind: "select" as const,
      search: true,
      options: () => {
        const names = (useEnvironmentStore.getState().devBranches[repo] ?? []).map((b) => b.name);
        if (!names.includes(current())) names.unshift(current());
        return names.map((name) => ({ value: name, label: name }));
      },
    },
    format: (v: unknown) => String(v),
    onShow: () => void useEnvironmentStore.getState().fetchDevBranches(repo),
    note: () => {
      const { devBranches, devBranchErrors } = useEnvironmentStore.getState();
      if (devBranchErrors[repo]) return `Couldn't list the branches: ${devBranchErrors[repo]}`;
      const list = devBranches[repo];
      if (!list || list.some((b) => b.name === current())) return null;
      return repo === "sleap-app" ? "This branch has no build to install." : "This branch isn't on GitHub anymore.";
    },
  };
}

/** What's known about the Python interpreters on this computer, when there's something to say. */
function pythonNote(): string | null {
  const { uv, interpreters, selectedPythonPath, pythonCheck, detectionStatus, detectionError } = useEnvironmentStore.getState();
  if (detectionStatus === "idle") return null;
  if (detectionStatus === "checking") return interpreters.length === 0 ? "Looking for Python…" : null;
  if (detectionStatus === "error") return `Couldn't look for Python: ${detectionError ?? "unknown error"}`;
  if (uv && !uv.available) return "uv isn't installed, so SLEAP can't look for Python. Install uv in the Environment panel.";
  if (interpreters.length === 0) return "No Python found. Install one in the Environment panel.";
  // A check of another path is left over from before the last change.
  if (selectedPythonPath && pythonCheck?.path === selectedPythonPath && !pythonCheck.version) {
    return "This Python didn't run. Choose another one.";
  }
  return null;
}

export const UPDATE_SETTINGS: SettingDef[] = [
  {
    id: "updates.appChannel",
    page: "updates",
    section: "SLEAP",
    label: "Update channel",
    description: "Which SLEAP builds are offered as updates. Help links follow it too.",
    docs: "installation#release-channels",
    aliases: ["stable", "latest", "dev", "pre-release", "beta", "environment panel"],
    platform: "desktop",
    apply: "nextUpdateCheck",
    resettable: false,
    locked: appUpdateLock,
    control: { kind: "select", options: APP_CHANNELS },
    format: (v) => APP_CHANNELS.find((c) => c.value === v)?.label ?? String(v),
    ...appSetting("updateChannel", { write: (v) => useAppStore.getState().setUpdateChannel(v) }),
  },
  {
    id: "updates.appBranch",
    page: "updates",
    section: "SLEAP",
    label: "Dev branch",
    description: "The branch Dev updates come from. Lists the branches that have a build.",
    docs: "installation#dev-branches",
    aliases: ["git", "main", "nightly"],
    platform: "desktop",
    apply: "nextUpdateCheck",
    resettable: false,
    hidden: () => useAppStore.getState().updateChannel !== "dev",
    locked: appUpdateLock,
    ...branchRow("sleap-app", () => useAppStore.getState().updateBranch),
    ...appSetting("updateBranch"),
  },
  {
    id: "updates.appInstall",
    page: "updates",
    section: "SLEAP",
    label: "Auto-update",
    description: "Download new versions in the background and install them when you quit. Never while SLEAP is open.",
    docs: "installation#updating",
    aliases: ["auto update", "automatic updates", "install on quit", "notify", "download"],
    platform: "desktop",
    apply: "nextUpdateCheck",
    control: { kind: "select", options: APP_INSTALL_MODES },
    format: (v) => APP_INSTALL_MODES.find((m) => m.value === v)?.label ?? String(v),
    ...appSetting("appInstallMode"),
  },
  {
    id: "updates.sleapNnChannel",
    page: "updates",
    section: "Training and inference",
    label: "sleap-nn channel",
    description: "Which sleap-nn is offered when you install or update it.",
    docs: "installation#keeping-sleap-nn-up-to-date",
    aliases: ["environment panel"],
    platform: "desktop",
    apply: "nextUpdateCheck",
    locked: installLock,
    control: { kind: "select", options: NN_CHANNELS },
    format: (v) => NN_CHANNELS.find((c) => c.value === v)?.label ?? String(v),
    ...storeSetting(useEnvironmentStore, "sleapNnChannel", (v) => useEnvironmentStore.getState().setSleapNnChannel(v), "sleap-app-environment"),
  },
  {
    id: "updates.sleapNnBranch",
    page: "updates",
    section: "Training and inference",
    label: "sleap-nn branch",
    description: "The branch sleap-nn is installed from on its Dev channel.",
    docs: "installation#dev-branches",
    aliases: ["git", "main", "dev"],
    platform: "desktop",
    apply: "nextUpdateCheck",
    hidden: () => useEnvironmentStore.getState().sleapNnChannel !== "dev",
    locked: installLock,
    ...branchRow("sleap-nn", () => useEnvironmentStore.getState().sleapNnBranch),
    ...storeSetting(useEnvironmentStore, "sleapNnBranch", (v) => useEnvironmentStore.getState().setSleapNnBranch(v), "sleap-app-environment"),
  },
  {
    id: "updates.sleapConnectChannel",
    page: "updates",
    section: "Training and inference",
    label: "sleap-connect channel",
    description: "Which sleap-connect is offered when you install or update it on this computer.",
    docs: "installation#keeping-sleap-nn-up-to-date",
    aliases: ["environment panel", "worker", "remote"],
    platform: "desktop",
    apply: "nextUpdateCheck",
    locked: installLock,
    control: { kind: "select", options: CONNECT_CHANNELS },
    format: (v) => CONNECT_CHANNELS.find((c) => c.value === v)?.label ?? String(v),
    ...storeSetting(useEnvironmentStore, "sleapConnectChannel", (v) => useEnvironmentStore.getState().setSleapConnectChannel(v), "sleap-app-environment"),
  },
  {
    id: "updates.sleapConnectBranch",
    page: "updates",
    section: "Training and inference",
    label: "sleap-connect branch",
    description: "The branch sleap-connect is installed from on its Dev channel.",
    docs: "installation#dev-branches",
    aliases: ["git", "main", "dev", "worker"],
    platform: "desktop",
    apply: "nextUpdateCheck",
    hidden: () => useEnvironmentStore.getState().sleapConnectChannel !== "dev",
    locked: installLock,
    ...branchRow("sleap-connect", () => useEnvironmentStore.getState().sleapConnectBranch),
    ...storeSetting(useEnvironmentStore, "sleapConnectBranch", (v) => useEnvironmentStore.getState().setSleapConnectBranch(v), "sleap-app-environment"),
  },
  {
    id: "updates.python",
    page: "updates",
    section: "Training and inference",
    label: "Python interpreter",
    description: "The Python that runs training and inference on this computer.",
    docs: "installation#environment-setup",
    aliases: ["python", "environment", "uv", "conda", "interpreters and paths"],
    platform: "desktop",
    apply: "nextRun",
    control: {
      kind: "select",
      options: () => {
        const { interpreters, selectedPythonPath } = useEnvironmentStore.getState();
        const opts = interpreters
          .filter((p) => p.path)
          .map((p) => ({
            value: p.path as string,
            label: `Python ${p.version} (${p.source === "managed" ? "uv managed" : p.source})${
              isPythonVersionCompatible(p.version) ? "" : " · unsupported by sleap-nn"
            }`,
          }));
        if (selectedPythonPath && !opts.some((o) => o.value === selectedPythonPath)) {
          opts.unshift({ value: selectedPythonPath, label: selectedPythonPath });
        }
        return opts;
      },
    },
    // Nothing has looked for Python yet unless the Environment panel was
    // opened, so the row looks when it's shown.
    onShow: () => {
      const { detectionStatus, refresh } = useEnvironmentStore.getState();
      if (detectionStatus === "idle" || detectionStatus === "error") void refresh();
    },
    note: pythonNote,
    resettable: false,
    ...(() => {
      const b = storeSetting(useEnvironmentStore, "selectedPythonPath", (v) => {
        const env = useEnvironmentStore.getState();
        // Not awaited: the choice is saved at once, and running the
        // interpreter to check it can take seconds (see pythonNote).
        if (v) void env.selectPython(v);
        else env.clearSelection();
      }, "sleap-app-environment");
      return { ...b, get: () => b.get() ?? "", default: "" };
    })(),
  } as SettingDef,
];

/** One line each for the Preferences rows (the Environment panel's wording runs longer). */
const AI_LEVEL_DESCRIPTIONS: Partial<Record<Level, string>> = {
  suggest: "Propose changes. Nothing changes until you accept them.",
  navigate: "Move your view: frames, instances, panels, Label QC and recent projects.",
  edit: "Change labels directly. Each change is one Undo step named after the app.",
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
    label: "Allow AI apps to control SLEAP",
    description: "Lets AI apps on this computer work with the open project, as far as the levels below allow.",
    docs: "installation#ai-apps",
    aliases: ["claude", "mcp", "assistant", "connector", "ai apps"],
    platform: "desktop",
    control: { kind: "toggle" },
    format: onOff,
    confirm: (next) =>
      next
        ? "AI apps on this computer will be able to see the open project (videos, labels, predictions, QC flags) and do what the levels below allow. Each app asks once before its first use."
        : null,
    ...storeSetting(useAiConnectorStore, "enabled", (v) => useAiConnectorStore.getState().setEnabled(v), "sleap-ai-connector"),
  },
  {
    id: "privacy.aiApps",
    page: "privacy",
    label: "AI apps",
    description: "Connect an AI app, review what it suggested, and revoke apps you allowed.",
    docs: "installation#ai-apps",
    alsoIn: AI_APPS_IN_ENVIRONMENT,
    aliases: ["claude", "mcp", "connect an ai app", "allowed apps", "revoke", "cursor", "codex"],
    platform: "desktop",
    control: { kind: "custom", render: () => createElement(AiAppsManager) },
  },
  // What AI apps may do (automation/levels.ts). Look is always on, so it has
  // no row. Shown once AI apps are allowed.
  ...LEVELS.filter((l) => l.ready && !l.locked).map(
    (l): SettingDef => ({
      id: `privacy.aiLevel.${l.id}`,
      page: "privacy",
      section: "What AI apps may do",
      label: l.label,
      description: AI_LEVEL_DESCRIPTIONS[l.id] ?? l.description,
      docs: "installation#ai-apps",
      alsoIn: AI_APPS_IN_ENVIRONMENT,
      aliases: ["ai apps", "mcp", "claude", "permission", "level"],
      platform: "desktop",
      control: { kind: "toggle" },
      format: onOff,
      hidden: () => !useAiConnectorStore.getState().enabled,
      confirm: (next) =>
        next && (l.id === "edit" || l.id === "jobs")
          ? l.id === "edit"
            ? "AI apps will be able to change labels directly, without a suggestion to accept first. Each change can be undone."
            : "AI apps will be able to start training, prediction and saving on this computer. SLEAP still asks you before each one."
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
