/**
 * A desktop invite session offers two spellings of SLEAP's code: the full one
 * (iroh + the localhost port SLEAP polls in "This computer" mode) and one
 * without the port, for "Remote machine" mode, where SLEAP never polls
 * 127.0.0.1. Without that, a `--local-only` worker given a Remote-mode code
 * waited for a localhost poll that never came.
 */
import { describe, it, expect } from "../bun-test";
import "fake-indexeddb/auto";
import { decodePairInvite } from "@/lib/protocolV1/pairCode";
import { startPairInviteSession, type InviteIpc } from "@/lib/protocolV1/pairInvite";

const APP_IROH_ID = "A".repeat(43);

function fakeIpc(appIrohId: string | null): InviteIpc {
  return {
    invoke: async (cmd) => {
      if (cmd.endsWith("iroh_pair_invite_start")) {
        if (!appIrohId) throw new Error("no iroh here");
        return { sessionId: 1, appIrohId, relayUrl: null, directAddrs: [] };
      }
      return undefined;
    },
    createChannel: <T,>() => ({ onmessage: null as ((payload: T) => void) | null }),
  };
}

describe("startPairInviteSession remote code", () => {
  it("offers the same invite without the localhost port", async () => {
    const session = await startPairInviteSession({
      irohAvailable: true,
      getIpc: async () => fakeIpc(APP_IROH_ID),
      onPaired: () => {},
    });
    try {
      const full = await decodePairInvite(session.inviteCode);
      expect(full.ws_port).toBe(9631);
      expect(full.app_iroh_id).toBe(APP_IROH_ID);

      expect(session.remoteInviteCode).not.toBeNull();
      const remote = await decodePairInvite(session.remoteInviteCode!);
      expect(remote.ws_port ?? null).toBeNull();
      expect(remote.app_iroh_id).toBe(APP_IROH_ID);
      expect(remote.secret).toBe(full.secret);
      expect(remote.expires_at).toBe(full.expires_at);
    } finally {
      await session.cancel();
    }
  });

  it("has no remote code without an iroh listener", async () => {
    const session = await startPairInviteSession({
      irohAvailable: true,
      getIpc: async () => fakeIpc(null),
      onPaired: () => {},
    });
    try {
      expect(session.remoteInviteCode).toBeNull();
      expect((await decodePairInvite(session.inviteCode)).ws_port).toBe(9631);
    } finally {
      await session.cancel();
    }
  });
});
