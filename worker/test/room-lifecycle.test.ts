// A room over time: when its alarm is set, what the alarm does, rooms from
// before encryption, waking from hibernation, and sockets that close or fail.

import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { BIG_CLIP_BYTES, CLIP_TTL_MS, Room, ROOM_TTL_MS } from "../src/room";
import { age, budgetOf, connect, createRoom, exists, held, inRoom, NAME_MAC, NAME_PHONE, newId, pattern, serverSocket, unreachableBudget, until } from "./helpers";

const alarmOf = (id: string) => inRoom(id, (_, state) => state.storage.getAlarm());
const storedKeys = (id: string) => inRoom(id, async (_, state) => [...(await state.storage.list()).keys()]);
const usedOf = (id: string) => inRoom(id, (room) => room.meta!.used);

// A room as it was kept before encryption: readable clips, under a short code.
async function oldRoom(id: string, meta: object) {
  await inRoom(id, async (_, state) => {
    state.storage.sql.exec("CREATE TABLE clips (id INTEGER PRIMARY KEY, kind TEXT, body TEXT)");
    state.storage.sql.exec("INSERT INTO clips (kind, body) VALUES ('text', 'a readable secret')");
    await state.storage.put("meta", meta);
    await state.storage.setAlarm(Date.now() + 60_000);
  });
}

describe("a room's alarm", () => {
  it("is set for 30 days after the room was last used", async () => {
    const id = await createRoom();
    expect(await alarmOf(id)).toBe((await usedOf(id)) + ROOM_TTL_MS);
    // Opening it counts as using it.
    await age(id, 3600_000);
    const a = await connect(id);
    await a.synced();
    const used = await usedOf(id);
    expect(used).toBeGreaterThan(Date.now() - 60_000);
    expect(await alarmOf(id)).toBe(used + ROOM_TTL_MS);
  });

  it("is set sooner when the room has a big file, for a week after the room was last used", async () => {
    const id = await createRoom();
    const a = await connect(id);
    await a.synced();
    a.clip(pattern(BIG_CLIP_BYTES + 1), { inline: false });
    const big = (await a.next("clip")).clip!;
    // A week after the room was last used (here: when the file was sent).
    const [at, used] = await until(async () => [await alarmOf(id), await usedOf(id)] as const, ([at, used]) => at === used + CLIP_TTL_MS);
    expect(at).toBe(used + CLIP_TTL_MS);
    expect(used).toBeGreaterThanOrEqual(big.at);
    // A big file's body goes, so the next check is for the room again.
    await age(id, CLIP_TTL_MS);
    await runDurableObjectAlarm(env.ROOMS.getByName(id));
    expect((await a.next("clip", (m) => m.clip!.id === big.id)).clip!.size).toBe(0);
    expect(await alarmOf(id)).toBe((await usedOf(id)) + ROOM_TTL_MS);
  });

  it("comes back in an hour while a device still has an unused room open", async () => {
    const id = await createRoom();
    const a = await connect(id);
    await a.synced();
    await age(id, ROOM_TTL_MS + 1);
    const before = Date.now();
    await runDurableObjectAlarm(env.ROOMS.getByName(id));
    const next = (await alarmOf(id))!;
    expect(next).toBeGreaterThanOrEqual(before + 3600_000);
    expect(next).toBeLessThan(Date.now() + 3600_000 + 1000);
    expect(await exists(id)).toBe(true);
  });

  it("removes an unused room even when the budget can't be told", async () => {
    const id = await createRoom();
    await age(id, ROOM_TTL_MS + 1);
    await inRoom(id, (room) => {
      room.env = { ...room.env, BUDGET: unreachableBudget };
    });
    await runDurableObjectAlarm(env.ROOMS.getByName(id));
    expect(await exists(id)).toBe(false);
    expect(await storedKeys(id)).toEqual([]);
  });

  it("does nothing for an id that isn't a room", async () => {
    const id = newId();
    await inRoom(id, (_, state) => state.storage.setAlarm(Date.now() + 60_000));
    expect(await runDurableObjectAlarm(env.ROOMS.getByName(id))).toBe(true);
    expect(await alarmOf(id)).toBeNull(); // not set again
    expect(await storedKeys(id)).toEqual([]);
    expect(await exists(id)).toBe(false);
  });
});

describe("a room from before encryption", () => {
  it("is wiped, and taken off the budget, the next time it wakes", async () => {
    const id = newId();
    await oldRoom(id, { code: "OLDRM4", created: 1, used: 1 }); // the first layout had no version
    await env.BUDGET.getByName("all").record("OLDRM4", 5000);
    const before = await budgetOf();
    await evictDurableObject(env.ROOMS.getByName(id));
    expect(await exists(id)).toBe(false);
    expect(await budgetOf()).toBe(before - 5000);
    await inRoom(id, async (_, state) => {
      expect([...(await state.storage.list()).keys()]).toEqual([]);
      expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'clips'").one().n).toBe(0);
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it("is wiped even when the budget can't be told", async () => {
    const id = newId();
    await oldRoom(id, { code: "OLDRM5", created: 1, used: 1, v: 2 });
    const { told, meta, keys } = await runInDurableObject(env.ROOMS.getByName(id), async (_, state) => {
      // The Room as it wakes, with a budget that can't be reached.
      let told: () => void;
      const telling = new Promise<void>((r) => (told = r));
      const budget = {
        getByName: () => ({
          record: () => {
            told();
            return Promise.reject(new Error("budget unreachable"));
          },
        }),
      } as unknown as typeof unreachableBudget;
      const room = new Room(state, { ...env, BUDGET: budget }) as unknown as { meta: unknown };
      await telling;
      await state.blockConcurrencyWhile(async () => {}); // its wake-up is done
      return { told: true, meta: room.meta, keys: [...(await state.storage.list()).keys()] };
    });
    expect(told).toBe(true);
    expect(meta).toBeNull();
    expect(keys).toEqual([]);
  });

  it("is kept as it is when it's the current layout", async () => {
    const id = await createRoom();
    await evictDurableObject(env.ROOMS.getByName(id));
    expect(await exists(id)).toBe(true);
  });
});

describe("waking from hibernation", () => {
  it("still knows who has the room open, and carries on", async () => {
    const id = await createRoom();
    const a = await connect(id, NAME_MAC);
    const b = await connect(id, NAME_PHONE);
    await a.synced();
    await b.synced();
    await a.next("peers", (m) => m.peers!.length === 2 && m.peers!.every((p) => p.name));
    a.clip(pattern(100));
    await b.next("clip");
    await evictDurableObject(env.ROOMS.getByName(id));
    // The sockets stayed open; the room wakes for the next message.
    b.clip(pattern(200), { nonce: "woke-0001" });
    expect((await a.next("clip", (m) => m.clip!.nonce === "woke-0001")).clip).toMatchObject({ size: 200, by: NAME_PHONE });
    const c = await connect(id);
    const { peers } = await c.next("room");
    expect(peers!.map((p) => p.name).sort()).toEqual(["", NAME_MAC, NAME_PHONE].sort()); // ("": c, not named yet)
    expect((await c.synced()).map((m) => m.clip!.size)).toEqual([100, 200]);
  });

  it("closes a socket to a room whose storage has gone", async () => {
    const id = await createRoom();
    const a = await connect(id);
    await a.synced();
    await inRoom(id, (_, state) => state.storage.deleteAll());
    await evictDurableObject(env.ROOMS.getByName(id));
    a.send({ t: "clear" });
    expect(await a.closing()).toBe(1011);
    expect(a.reason).toBe("no such room");
  });
});

describe("sockets closing", () => {
  it("tells the others when a device goes, however it closes", async () => {
    const id = await createRoom();
    const a = await connect(id, NAME_MAC);
    const b = await connect(id, NAME_PHONE);
    await a.synced();
    await b.synced();
    await b.next("peers", (m) => m.peers!.length === 2);
    a.ws.close(); // no code: the room sees 1005
    const { peers } = await b.next("peers", (m) => m.peers!.length === 1);
    expect(peers).toEqual([{ id: b.you, name: NAME_PHONE }]);
  });

  it("closes a socket that dropped (1006) with a normal close", async () => {
    const id = await createRoom();
    const a = await connect(id);
    const b = await connect(id);
    await a.synced();
    await b.synced();
    await inRoom(id, (room, state) => room.webSocketClose(serverSocket(state, a), 1006, "dropped"));
    expect(await a.closing()).toBe(1000);
    await b.next("peers", (m) => m.peers!.length === 1 && m.peers![0].id === b.you);
  });

  it("closes a socket that failed, and tells the others it's gone", async () => {
    const id = await createRoom();
    const a = await connect(id);
    const b = await connect(id);
    await a.synced();
    await b.synced();
    await b.next("peers", (m) => m.peers!.length === 2);
    await a.next("peers", (m) => m.peers!.length === 2);
    a.inbox = [];
    await inRoom(id, (room, state) => room.webSocketError(serverSocket(state, a)));
    expect(await a.closing()).toBe(1011);
    expect(a.reason).toBe("error");
    await b.next("peers", (m) => m.peers!.length === 1 && m.peers![0].id === b.you);
    // Not told its own leaving.
    expect(a.inbox.some((m) => m.t === "peers")).toBe(false);
  });

  it("doesn't mind being told twice that a socket closed", async () => {
    const id = await createRoom();
    const a = await connect(id);
    const b = await connect(id);
    await a.synced();
    await b.synced();
    await inRoom(id, async (room, state) => {
      const s = serverSocket(state, a);
      await room.webSocketClose(s, 1000, "bye");
      await room.webSocketClose(s, 1000, "bye");
      await room.webSocketError(s);
    });
    expect(await a.closing()).toBe(1000);
    await b.next("peers", (m) => m.peers!.length === 1);
    expect(await held(id)).toBeGreaterThan(0);
  });
});
