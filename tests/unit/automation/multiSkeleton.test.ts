// Why: in a project with several skeletons (mouse pose + 1-node pellet), AI agents must see
// every skeleton and add an instance of the skeleton they mean, never silently the first.
import { describe, it, expect, beforeEach } from "../../bun-test";
import { Instance, Skeleton } from "@talmolab/sleap-io.js";
import { useAppStore } from "@/stores/appStore";
import { useProposalStore } from "@/stores/proposalStore";
import { useAiChangeStore } from "@/stores/aiChangeStore";
import { commandContext } from "@/commands/CommandContext";
import { registry } from "@/automation/tools";
import { enabledLevels } from "@/automation/levels";
import { AutomationError } from "@/automation/errors";
import { loadFixtureWithOneInstance } from "../helpers/automationFixture";

const EDIT = { client: "Cursor", levels: enabledLevels({ edit: true }) };
const json = (r: { content: { type: string; text?: string }[] }) => JSON.parse(r.content.find((c) => c.type === "text")!.text!);

let project: ReturnType<typeof loadFixtureWithOneInstance>;
let pellet: Skeleton;

beforeEach(async () => {
  useProposalStore.getState().clear();
  project = loadFixtureWithOneInstance();
  project.skeleton.name = "mouse";
  pellet = new Skeleton({ nodes: ["centroid"], name: "pellet" });
  project.labels.skeletons.push(pellet);
  commandContext.reset();
  useAiChangeStore.getState().clear();
  await Promise.resolve();
});

const added = (f: number) => {
  const lf = project.labels.find({ video: project.video, frameIdx: f })[0];
  return lf.instances[lf.instances.length - 1];
};

describe("several skeletons", () => {
  it("get_session lists every skeleton, which one is active, and its instances", async () => {
    // An unused skeleton doesn't make a multi-skeleton project; a labeled pellet does.
    project.labels.find({ video: project.video, frameIdx: 10 })[0].instances.push(Instance.empty({ skeleton: pellet }));
    const s = json(await registry.call("get_session", {}));
    expect(s.skeleton.name).toBe("mouse");
    expect(s.skeletons.map((k: { name: string; active: boolean; instances: number; nodes: string[] }) => [k.name, k.active, k.instances, k.nodes])).toEqual([
      ["mouse", true, 3, ["nose", "head", "tail"]],
      ["pellet", false, 1, ["centroid"]],
    ]);
  });

  it("get_session has no skeletons list on a one-skeleton project", async () => {
    project.labels.skeletons.pop();
    const s = json(await registry.call("get_session", {}));
    expect(s.skeletons).toBeUndefined();
    expect(s.skeleton.nodes).toEqual(["nose", "head", "tail"]);
  });

  it("add_instance uses the skeleton it names", async () => {
    await registry.call("add_instance", { video: 0, frame: 60, nodes: { centroid: [5, 6] }, skeleton: "pellet", reason: "pellet" }, EDIT);
    const inst = added(60);
    expect(inst.skeleton).toBe(pellet);
    expect(inst.points[0].xy).toEqual([5, 6]);
  });

  it("add_instance without a skeleton uses the active one, not the first", async () => {
    useAppStore.setState({ skeleton: pellet });
    await registry.call("add_instance", { video: 0, frame: 61, nodes: { centroid: [1, 2] }, reason: "pellet" }, EDIT);
    expect(added(61).skeleton).toBe(pellet);
  });

  it("refuses a skeleton name the project doesn't have, naming the ones it has", async () => {
    let err: AutomationError | null = null;
    try {
      await registry.call("add_instance", { video: 0, frame: 62, nodes: { nose: [1, 2] }, skeleton: "rat", reason: "x" }, EDIT);
    } catch (e) {
      err = e as AutomationError;
    }
    expect(err?.code).toBe("BAD_INPUT");
    expect(err?.message).toContain("mouse, pellet");
  });

  it("batch's add_instance takes a skeleton too", async () => {
    await registry.call(
      "batch",
      { edits: [{ op: "add_instance", video: 0, frame: 63, nodes: { centroid: [3, 3] }, skeleton: "pellet" }], reason: "x" },
      EDIT,
    );
    expect(added(63).skeleton).toBe(pellet);
  });
});
