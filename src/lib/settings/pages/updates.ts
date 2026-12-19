/**
 * Preferences ▸ Updates & environment: update channels, Dev branches,
 * auto-update and the Python interpreter.
 *
 * Its own module (re-exported by system.ts for the registry) because the
 * Environment panel draws some of these rows inline (its channel pickers) and
 * needs them without loading the whole settings registry.
 */
import { useAppStore } from "@/stores/appStore";
import { useEnvironmentStore } from "@/stores/environmentStore";
import { usePreferencesStore } from "@/stores/preferencesStore";
import type { DevRepo } from "@/lib/devBranch";
import { isPythonVersionCompatible } from "@/lib/sleapNnVersion";
import { appSetting, storeSetting } from "../adapters";
import type { SettingDef } from "../types";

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
    alsoIn: "Environment panel ▸ SLEAP",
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
    alsoIn: "Environment panel ▸ SLEAP",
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
    alsoIn: "Environment panel ▸ Auto-update SLEAP",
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
    alsoIn: "Environment panel ▸ sleap-nn",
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
    alsoIn: "Environment panel ▸ sleap-nn",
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
    alsoIn: "Environment panel ▸ sleap-connect",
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
    alsoIn: "Environment panel ▸ sleap-connect",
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

/** One of the rows above, by id. */
export function updateSetting(id: string): SettingDef | undefined {
  return UPDATE_SETTINGS.find((s) => s.id === id);
}
