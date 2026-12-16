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

/** What the text in the box is. `fromLink`: the id was read out of a huggingface.co link. */
export type ModelRef =
  | { kind: "hub"; id: string; fromLink?: boolean }
  | { kind: "local"; path: string }
  | { kind: "invalid"; reason: string };

// HuggingFace repo names: letters, digits, `-`, `_`, `.`; max 96 characters each part.
const HUB_PART = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;

const LINK = /^(?:https?:\/\/)?(?:www\.)?(?:huggingface\.co|hf\.co)(?:\/|$)/i;

/** huggingface.co pages that aren't models. */
const NOT_MODEL_PAGES: Record<string, string> = {
  datasets: "That's a dataset link, not a model.",
  spaces: "That's a Space link, not a model.",
};

/**
 * The model id in a huggingface.co link. Model pages are
 * `huggingface.co/<org>/<name>` with optional `/tree/<rev>`, `/blob/...`,
 * `/resolve/...` after; very old models have no org (`huggingface.co/<name>`).
 */
function idFromLink(s: string): ModelRef {
  const path = s.replace(LINK, "").split(/[?#]/)[0];
  const parts = path.split("/").filter(Boolean);
  if (parts.length === 0) return { kind: "invalid", reason: "That link has no model in it." };
  if (NOT_MODEL_PAGES[parts[0]]) return { kind: "invalid", reason: NOT_MODEL_PAGES[parts[0]] };
  const start = parts[0] === "models" ? 1 : 0;
  const rest = parts.slice(start);
  const PAGE_TAILS = new Set(["tree", "blob", "resolve", "discussions", "commits", "commit"]);
  const id = rest.length >= 2 && !PAGE_TAILS.has(rest[1]) ? rest.slice(0, 2) : rest.slice(0, 1);
  if (id.length === 0 || !id.every((p) => HUB_PART.test(p))) {
    return { kind: "invalid", reason: "Couldn't find a model id in that link." };
  }
  return { kind: "hub", id: id.join("/"), fromLink: true };
}

/** Classify the text: a Hub id (typed, or read from a link), a local folder, or neither. */
export function parseModelRef(text: string): ModelRef {
  const s = text.trim();
  if (!s) return { kind: "invalid", reason: "Enter a model id." };
  if (LINK.test(s)) return idFromLink(s);
  if (/^https?:\/\//i.test(s)) {
    return { kind: "invalid", reason: "Only huggingface.co links work here, or an id like org/name." };
  }
  if (/^(\/|~|\.{1,2}\/|[A-Za-z]:[\\/]|\\\\)/.test(s)) return { kind: "local", path: s };
  const parts = s.split("/");
  // One part: a very old org-less id (bert-base-uncased) is still valid; the Hub check decides.
  if (parts.length > 2 || !parts.every((p) => HUB_PART.test(p)) || s.includes("..")) {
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
  | { status: "warn"; message: string; /** The repo needs an accepted license and a login to download. */ gated?: true }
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
      gated: true,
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
      message: id.includes("/")
        ? "Not found on HuggingFace. Check the spelling; a private model can't be checked from here."
        : `Not found on HuggingFace. Ids look like org/name (timm models: timm/${id}).`,
    };
  }
  if (!res.ok) return { status: "unknown", message: `huggingface.co answered ${res.status}; couldn't check this id.` };
  try {
    const info = (await res.json()) as HubModelInfo;
    const judged = judgeHubModel(info);
    // Old org-less ids redirect to their new home (bert-base-uncased → google-bert/...).
    if (info.id && info.id !== id && judged.status !== "error") {
      return { ...judged, message: `${judged.message} Now named ${info.id}.` };
    }
    return judged;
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
