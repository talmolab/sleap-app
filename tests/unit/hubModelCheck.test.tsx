/**
 * The Pretrained backbone's "Other HuggingFace model" box: what counts as an
 * id, how a huggingface.co answer is judged, and the check shown as you type.
 */
import { describe, it, expect, afterEach, vi } from "../bun-test";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import {
  parseModelRef,
  judgeHubModel,
  checkHubModel,
  checkLocalModel,
} from "@/lib/hubModelCheck";
import { PretrainedModelIdInput } from "@/components/dialogs/PretrainedModelIdInput";

const answer = (status: number, body: unknown = {}) =>
  Promise.resolve({ ok: status >= 200 && status < 300, status, json: async () => body });

describe("parseModelRef", () => {
  it("takes HuggingFace ids, timm ones included (same org/name format)", () => {
    expect(parseModelRef("facebook/dinov2-small")).toEqual({ kind: "hub", id: "facebook/dinov2-small" });
    expect(parseModelRef(" timm/vit_small_patch16_dinov3.lvd1689m ")).toEqual({
      kind: "hub",
      id: "timm/vit_small_patch16_dinov3.lvd1689m",
    });
  });

  it("explains a bare name and points timm users at the timm/ org", () => {
    const r = parseModelRef("vit_small_patch16_224");
    expect(r.kind).toBe("invalid");
    expect(r.kind === "invalid" && r.reason).toContain("timm/vit_small_patch16_224");
  });

  it("turns a pasted huggingface.co link into the id to use", () => {
    const r = parseModelRef("https://huggingface.co/facebook/dinov2-small/tree/main");
    expect(r.kind === "invalid" && r.reason).toContain("facebook/dinov2-small");
  });

  it("treats paths as local folders", () => {
    expect(parseModelRef("/data/models/my-vit").kind).toBe("local");
    expect(parseModelRef("~/models/vit").kind).toBe("local");
    expect(parseModelRef("C:\\models\\vit").kind).toBe("local");
  });

  it("rejects ids with too many parts or bad characters", () => {
    expect(parseModelRef("a/b/c").kind).toBe("invalid");
    expect(parseModelRef("org/na me").kind).toBe("invalid");
    expect(parseModelRef("").kind).toBe("invalid");
  });
});

describe("judgeHubModel", () => {
  it("accepts timm and transformers models", () => {
    expect(judgeHubModel({ library_name: "timm" })).toMatchObject({ status: "ok", library: "timm" });
    expect(judgeHubModel({ library_name: "transformers" })).toMatchObject({ status: "ok", library: "transformers" });
    expect(judgeHubModel({ tags: ["timm", "pytorch"] })).toMatchObject({ status: "ok", library: "timm" });
  });

  it("warns about gated models and other libraries", () => {
    const gated = judgeHubModel({ library_name: "transformers", gated: "manual" });
    expect(gated.status).toBe("warn");
    expect(gated.message).toContain("hf auth login");
    expect(judgeHubModel({ library_name: "open_clip" })).toMatchObject({ status: "warn" });
  });
});

describe("checkHubModel", () => {
  it("looks the id up on the HuggingFace API", async () => {
    const urls: string[] = [];
    const fetchFn = (url: string) => {
      urls.push(url);
      return answer(200, { library_name: "timm", gated: false });
    };
    const r = await checkHubModel("timm/vit_small_patch16_dinov3.lvd1689m", fetchFn);
    expect(r.status).toBe("ok");
    expect(urls[0]).toBe(
      "https://huggingface.co/api/models/timm/vit_small_patch16_dinov3.lvd1689m"
    );
  });

  it("reports a missing repo (the Hub answers 401 when logged out)", async () => {
    expect((await checkHubModel("facebook/nope", () => answer(401))).status).toBe("error");
    expect((await checkHubModel("facebook/nope", () => answer(404))).status).toBe("error");
  });

  it("says it couldn't check when offline or the Hub errors", async () => {
    expect((await checkHubModel("a/b", () => Promise.reject(new Error("offline")))).status).toBe("unknown");
    expect((await checkHubModel("a/b", () => answer(503))).status).toBe("unknown");
  });
});

describe("checkLocalModel", () => {
  it("needs the folder and its config.json", async () => {
    const files = new Set(["/m/vit", "/m/vit/config.json", "/m/empty"]);
    const exists = async (p: string) => files.has(p);
    expect((await checkLocalModel("/m/vit/", exists)).status).toBe("ok");
    expect((await checkLocalModel("/m/empty", exists)).message).toContain("config.json");
    expect((await checkLocalModel("/m/missing", exists)).status).toBe("error");
    expect((await checkLocalModel("/m/vit", null)).status).toBe("unknown");
  });
});

describe("PretrainedModelIdInput", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    cleanup();
    globalThis.fetch = realFetch;
  });

  it("flags a bad id right away without asking the Hub", async () => {
    const fetchSpy = vi.fn(() => answer(200, { library_name: "timm" }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    render(<PretrainedModelIdInput value="" onCommit={() => {}} />);
    fireEvent.change(screen.getByLabelText("HuggingFace model id or local folder"), {
      target: { value: "dinov2-small" },
    });
    const line = screen.getByTestId("model-id-check");
    expect(line.dataset.status).toBe("error");
    expect(line.textContent).toContain("org/name");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("checks a typed id on HuggingFace and commits it on blur", async () => {
    globalThis.fetch = vi.fn(() => answer(200, { library_name: "transformers" })) as unknown as typeof fetch;
    const committed: string[] = [];
    const onCommit = (id: string) => committed.push(id);
    render(<PretrainedModelIdInput value="" onCommit={onCommit} />);
    const box = screen.getByLabelText("HuggingFace model id or local folder");
    fireEvent.change(box, { target: { value: "facebook/dinov2-small" } });
    expect(screen.getByTestId("model-id-check").dataset.status).toBe("checking");
    await waitFor(() => expect(screen.getByTestId("model-id-check").dataset.status).toBe("ok"), { timeout: 2000 });
    expect(screen.getByTestId("model-id-check").textContent).toContain("Found on HuggingFace (transformers)");
    fireEvent.blur(box);
    expect(committed).toEqual(["facebook/dinov2-small"]);
  });

  it("shows a missing id as an error", async () => {
    globalThis.fetch = vi.fn(() => answer(401)) as unknown as typeof fetch;
    render(<PretrainedModelIdInput value="facebook/dinov2-smal" onCommit={() => {}} />);
    await waitFor(() => expect(screen.getByTestId("model-id-check").dataset.status).toBe("error"), { timeout: 2000 });
    expect(screen.getByTestId("model-id-check").textContent).toContain("Not found on HuggingFace");
  });
});
