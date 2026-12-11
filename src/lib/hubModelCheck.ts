/**
 * Check a pretrained backbone's `model_name` before training.
 *
 * sleap-nn reads `pretrained.model_name` with `transformers.AutoConfig`, so it
 * takes a HuggingFace Hub repo id (`org/name`) or a local model folder. timm
 * models are Hub repos too, under the `timm` org (`timm/<architecture>.<tag>`):
 * there is no separate timm id format. The library the repo is tagged with
 * decides how sleap-nn builds it (timm → `TimmWrapperModel`, else
 * transformers).
 */

/** What the text in the box is. */
export type ModelRef =
  | { kind: "hub"; id: string }
  | { kind: "local"; path: string }
  | { kind: "invalid"; reason: string };

// HuggingFace repo names: letters, digits, `-`, `_`, `.`; max 96 characters each part.
const HUB_PART = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;

/** Classify the text: a Hub id, a local folder, or neither. */
export function parseModelRef(text: string): ModelRef {
  const s = text.trim();
  if (!s) return { kind: "invalid", reason: "Enter a model id." };
  if (/^https?:\/\//i.test(s)) {
    const m = s.match(/^https?:\/\/(?:www\.)?huggingface\.co\/([^/?#]+)\/([^/?#]+)/i);
    if (m && HUB_PART.test(m[1]) && HUB_PART.test(m[2])) {
      return { kind: "invalid", reason: `Use the id, not the link: ${m[1]}/${m[2]}` };
    }
    return { kind: "invalid", reason: "Use a HuggingFace id like org/name, not a link." };
  }
  if (/^(\/|~|\.{1,2}\/|[A-Za-z]:[\\/]|\\\\)/.test(s)) return { kind: "local", path: s };
  const parts = s.split("/");
  if (parts.length === 1) {
    return {
      kind: "invalid",
      reason: `HuggingFace ids look like org/name (timm models: timm/${s}).`,
    };
  }
  if (parts.length !== 2 || !parts.every((p) => HUB_PART.test(p)) || s.includes("..")) {
    return { kind: "invalid", reason: "HuggingFace ids look like org/name, e.g. facebook/dinov2-small." };
  }
  return { kind: "hub", id: s };
}

/** The pieces of `GET https://huggingface.co/api/models/<id>` read here. */
export interface HubModelInfo {
  id?: string;
  library_name?: string;
  gated?: false | "auto" | "manual" | boolean;
  private?: boolean;
  tags?: string[];
}

export type HubCheck =
  | { status: "ok"; library?: "timm" | "transformers"; message: string }
  | { status: "warn"; message: string }
  | { status: "error"; message: string }
  | { status: "unknown"; message: string };

/** Judge a Hub API answer: whether sleap-nn can load the repo, and what to tell the user. */
export function judgeHubModel(info: HubModelInfo): HubCheck {
  const tags = info.tags ?? [];
  const lib = info.library_name ?? (tags.includes("timm") ? "timm" : tags.includes("transformers") ? "transformers" : undefined);
  if (lib !== "timm" && lib !== "transformers") {
    return {
      status: "warn",
      message: `Found, but it's a ${lib ?? "untagged"} model: sleap-nn loads transformers and timm models only.`,
    };
  }
  const libText = lib === "timm" ? "timm" : "transformers";
  if (info.gated) {
    return {
      status: "warn",
      message: `Found (${libText}), but gated: accept its license on huggingface.co and log in with \`hf auth login\` on the machine that trains.`,
    };
  }
  return { status: "ok", library: lib, message: `Found on HuggingFace (${libText}).` };
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Pick<Response, "ok" | "status" | "json">>;

/** Look a Hub id up on huggingface.co. Never throws. */
export async function checkHubModel(
  id: string,
  fetchFn: FetchLike = (u, i) => fetch(u, i),
  signal?: AbortSignal
): Promise<HubCheck> {
  let res: Awaited<ReturnType<FetchLike>>;
  try {
    const [org, name] = id.split("/");
    res = await fetchFn(
      `https://huggingface.co/api/models/${encodeURIComponent(org)}/${encodeURIComponent(name)}`,
      { signal }
    );
  } catch {
    return { status: "unknown", message: "Couldn't reach huggingface.co to check this id." };
  }
  // Hub answers 401 (not 404) for a repo that doesn't exist or is private when not logged in.
  if (res.status === 401 || res.status === 404) {
    return {
      status: "error",
      message: "Not found on HuggingFace. Check the spelling; a private model can't be checked from here.",
    };
  }
  if (!res.ok) return { status: "unknown", message: `huggingface.co answered ${res.status}; couldn't check this id.` };
  try {
    return judgeHubModel((await res.json()) as HubModelInfo);
  } catch {
    return { status: "unknown", message: "Couldn't read huggingface.co's answer." };
  }
}

/** Check a local model folder: sleap-nn reads its `config.json`. */
export async function checkLocalModel(
  path: string,
  exists: ((p: string) => Promise<boolean>) | null
): Promise<HubCheck> {
  if (!exists) {
    return { status: "unknown", message: "A local folder: checked on the machine that trains." };
  }
  const dir = path.replace(/[\\/]+$/, "");
  try {
    if (!(await exists(dir))) return { status: "error", message: "This folder doesn't exist on this computer." };
    if (!(await exists(`${dir}/config.json`))) {
      return { status: "error", message: "No config.json in this folder: it isn't a saved HuggingFace model." };
    }
  } catch {
    return { status: "unknown", message: "Couldn't check this folder." };
  }
  return { status: "ok", message: "Local model folder with a config.json." };
}
