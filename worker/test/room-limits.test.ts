// What a room holds to: how many devices, how fast each may send, how much
// it keeps, and what happens when Clipboard's budget says no or can't be
// reached, including answers that come back after something else changed.

import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { MAX_BYTES_PER_ADDRESS, MAX_TOTAL_BYTES } from "../src/budget";
import { CLIP_OVERHEAD, MAX_CONNECTIONS, MAX_INLINE_ROOM_BYTES, MAX_ROOM_BYTES, ROOM_OVERHEAD } from "../src/room";
import { BASE, budgetOf, type Client, chunkRows, connect, createRoom, download, held, inRoom, META, NAME_MAC, ORIGIN, pattern, serverSocket, unreachableBudget } from "./helpers";

type Conn = { id: string; name: string; ip?: string; tokens: number; at: number; strikes: number };
// Set a connection's rate state, as if it had been sending.
const rateOf = (id: string, c: Client, set?: Partial<Conn>) =>
  inRoom(id, (_, state) => {
    const s = serverSocket(state, c);
    const conn = s.deserializeAttachment() as Conn;
    if (set) s.serializeAttachment({ ...conn, ...set });
    return conn;
  });
// Put a clip straight into a room's rows (past the rate limit, and without
// its bytes: only its size counts).
const putRow = (id: string, size: number, inline: boolean) =>
  inRoom(id, (_, state) =>
    state.storage.sql
      .exec<{ id: number }>("INSERT INTO clips (meta, inline, data, size, by, src, at) VALUES (?, ?, NULL, ?, '', 'x', ?) RETURNING id", META, inline ? 1 : 0, size, Date.now())
      .one().id,
  );
const clipCount = (id: string) => inRoom(id, (_, state) => state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM clips").one().n);
const addressRows = () => runInDurableObject(env.BUDGET.getByName("all"), (_, state) => state.storage.sql.exec<{ bytes: number }>("SELECT bytes FROM addresses").toArray());

describe("how many devices", () => {
  it("lets 20 devices have a room open, turns the 21st away, and says so when looked up", async () => {
    const id = await createRoom();
    const clients: Client[] = [];
    for (let i = 0; i < MAX_CONNECTIONS; i++) clients.push(await connect(id));
    const turned = await SELF.fetch(`${BASE}/rooms/${id}/ws`, { headers: { Upgrade: "websocket", Origin: ORIGIN } });
    expect(turned.status).toBe(503);
    expect(await turned.text()).toBe("this room is full");
    const info = await SELF.fetch(`${BASE}/rooms/${id}`, { headers: { Origin: ORIGIN } });
    expect(await info.json()).toEqual({ code: id, devices: MAX_CONNECTIONS, full: true });
    // One leaves: there's room again.
    clients[0].ws.close(1000);
    await clients[1].next("peers", (m) => m.peers!.length === MAX_CONNECTIONS - 1);
    const back = await connect(id);
    await back.synced();
  });
});

describe("how fast a device may send", () => {
  it("refills at 3 a second after a burst", async () => {
    const id = await createRoom();
    const a = await connect(id);
    await a.synced();
    // Out of messages, a second ago: three have come back since.
    await rateOf(id, a, { tokens: 0, at: Date.now() - 1000 });
    for (let i = 0; i < 4; i++) a.send({ t: "delete", id: 1000 + i });
    for (let i = 0; i < 3; i++) await a.next("usage");
    expect(await a.next("error")).toMatchObject({ message: "Slow down a little.", for: "delete" });
    expect(a.inbox.filter((m) => m.t === "usage")).toEqual([]);
  });

  it("never banks more than a burst of 20", async () => {
    const id = await createRoom();
    const a = await connect(id);
    await a.synced();
    await rateOf(id, a, { tokens: 20, at: Date.now() - 3600_000 }); // an hour quiet
    for (let i = 0; i < 21; i++) a.send({ t: "delete", id: 1000 + i });
    expect(await a.next("error")).toMatchObject({ message: "Slow down a little.", for: "delete" });
    expect(a.inbox.filter((m) => m.t === "usage")).toHaveLength(20);
  });

  it("closes a connection refused 15 times in a row", async () => {
    const id = await createRoom();
    const a = await connect(id);
    const b = await connect(id);
    await a.synced();
    await b.synced();
    await rateOf(id, a, { tokens: 0, at: Date.now(), strikes: 13 });
    a.send({ t: "clear" }); // the 14th: still told to slow down
    expect(await a.next("error")).toMatchObject({ message: "Slow down a little.", for: "clear" });
    expect(a.closed).toBeNull();
    a.send({ t: "clear" }); // the 15th
    expect(await a.closing()).toBe(1008);
    expect(a.reason).toBe("too many messages");
    // Nothing it sent got through; the other device is told it left.
    expect(b.inbox.some((m) => m.t === "cleared")).toBe(false);
    await b.next("peers", (m) => m.peers!.length === 1);
  });

  it("forgives the strikes once a message gets through", async () => {
    const id = await createRoom();
    const a = await connect(id);
    await a.synced();
    await rateOf(id, a, { tokens: 1, at: Date.now(), strikes: 14 });
    a.send({ t: "name", name: NAME_MAC });
    await a.next("peers", (m) => m.peers![0].name === NAME_MAC);
    expect((await rateOf(id, a)).strikes).toBe(0);
    await rateOf(id, a, { tokens: 0, at: Date.now() });
    for (let i = 0; i < 14; i++) a.send({ t: "clear" });
    for (let i = 0; i < 14; i++) await a.next("error");
    expect(a.closed).toBeNull();
    expect((await rateOf(id, a)).strikes).toBe(14);
  });

  it("answers a heartbeat without using up the rate", async () => {
    const id = await createRoom();
    const a = await connect(id);
    await a.synced();
    await rateOf(id, a, { tokens: 0, at: Date.now(), strikes: 14 });
    for (let i = 0; i < 30; i++) a.send({ t: "ping" });
    for (let i = 0; i < 30; i++) await a.next("pong");
    expect(a.closed).toBeNull();
    expect((await rateOf(id, a)).strikes).toBe(14);
  });
});

describe("how much a room keeps", () => {
  it("lets the oldest clips go past 500 MB, files included", async () => {
    const id = await createRoom();
    const a = await connect(id);
    await a.synced();
    const first = await putRow(id, 200 * 1024 * 1024, false);
    const second = await putRow(id, 200 * 1024 * 1024, false);
    const third = await putRow(id, MAX_ROOM_BYTES - 400 * 1024 * 1024 - 2000, false);
    a.clip(pattern(3000), { inline: false });
    const trimmed = await a.next("deleted");
    expect(trimmed.ids).toEqual([first]);
    expect(trimmed.full).toBe(true); // (pages say the room was full)
    const clip = (await a.next("clip")).clip!;
    const kept = (await (await connect(id)).synced()).map((m) => m.clip!.id);
    expect(kept).toEqual([second, third, clip.id]);
    expect((await held(id)) - ROOM_OVERHEAD).toBeLessThanOrEqual(MAX_ROOM_BYTES);
  });

  it("never lets the clip just sent or changed go, even when it's the oldest", async () => {
    const id = await createRoom();
    const a = await connect(id);
    await a.synced();
    a.clip(pattern(100));
    const oldest = (await a.next("clip")).clip!;
    const filler = await putRow(id, MAX_INLINE_ROOM_BYTES - 1000, true);
    a.edit(oldest.id, META, pattern(5000));
    expect((await a.next("deleted")).ids).toEqual([filler]);
    expect((await a.next("clip", (m) => m.clip!.id === oldest.id)).clip!.size).toBe(5000);
    expect(await clipCount(id)).toBe(1);
  });

  it("keeps a single clip whatever its size", async () => {
    const id = await createRoom();
    const a = await connect(id);
    await a.synced();
    // A room with one clip already over every limit (as a room's rows might
    // be after the limits were lowered): sending another lets that one go,
    // and the new one stays.
    const huge = await putRow(id, MAX_ROOM_BYTES + 1, true);
    a.clip(pattern(100));
    expect((await a.next("deleted")).ids).toEqual([huge]);
    expect((await a.next("clip")).clip!.size).toBe(100);
    expect(await clipCount(id)).toBe(1);
  });

  it("lets only text and pictures go to keep within the 100 MB for them, not older files", async () => {
    const id = await createRoom();
    const a = await connect(id);
    await a.synced();
    a.clip(pattern(3000), { inline: false });
    const file = (await a.next("clip")).clip!;
    const inline = await putRow(id, MAX_INLINE_ROOM_BYTES - 50, true);
    a.clip(pattern(100));
    expect((await a.next("deleted")).ids).toEqual([inline]);
    await a.next("clip");
    expect(new Uint8Array(await (await download(id, file.id)).arrayBuffer())).toEqual(pattern(3000));
  });

  it("counts a clip's meta, sender's name and nonce, and its row, as well as its body", async () => {
    const id = await createRoom();
    const a = await connect(id, NAME_MAC);
    await a.synced();
    await a.next("peers", (m) => m.peers![0].name === NAME_MAC);
    a.clip(pattern(100), { nonce: "count-0001", meta: "QUJDRA==" });
    await a.next("clip");
    expect((await held(id)) - ROOM_OVERHEAD).toBe(100 + "QUJDRA==".length + NAME_MAC.length + "count-0001".length + CLIP_OVERHEAD);
  });
});

describe("when the budget says no", () => {
  it("turns away an edit that grows a clip past the address's day, saying which clip", async () => {
    const id = await createRoom();
    const ip = "198.51.100.61";
    const a = await connect(id, undefined, ip);
    await a.synced();
    a.clip(pattern(100));
    const text = (await a.next("clip")).clip!;
    await env.BUDGET.getByName("all").reserve("elsewhere", { total: 1, adds: MAX_BYTES_PER_ADDRESS - 1000, address: ip, created: 0 });
    a.edit(text.id, META, pattern(5000));
    expect(await a.next("error")).toEqual({ t: "error", message: "That's more than one network can send in a day. Try again tomorrow.", for: "edit", id: text.id });
    // Unchanged.
    const [kept] = await (await connect(id)).synced();
    expect(kept.clip!.size).toBe(100);
    expect([...kept.body!]).toEqual([...pattern(100)]);
    // An edit that doesn't grow it isn't asked about.
    a.edit(text.id, META, pattern(90));
    expect((await a.next("clip", (m) => m.clip!.id === text.id)).clip!.size).toBe(90);
    await env.BUDGET.getByName("all").record("elsewhere", 0);
  });

  it("turns away an edit that grows a clip when Clipboard is full", async () => {
    const id = await createRoom();
    const a = await connect(id);
    await a.synced();
    a.clip(pattern(100));
    const text = (await a.next("clip")).clip!;
    const budget = env.BUDGET.getByName("all");
    await budget.record("full-up", MAX_TOTAL_BYTES - (await budgetOf()));
    a.edit(text.id, "QUJDREVGR0g=");
    expect(await a.next("error")).toMatchObject({ message: expect.stringMatching(/out of space/), for: "edit", id: text.id });
    a.edit(text.id, "QQ=="); // shorter: fine
    expect((await a.next("clip", (m) => m.clip!.id === text.id)).clip!.meta).toBe("QQ==");
    await budget.record("full-up", 0);
  });

  it("says to try again when the budget can't be reached, and keeps nothing", async () => {
    const id = await createRoom();
    const a = await connect(id);
    await a.synced();
    a.clip(pattern(100));
    const text = (await a.next("clip")).clip!;
    await inRoom(id, (room) => {
      room.env = { ...room.env, BUDGET: unreachableBudget };
    });
    a.clip(pattern(3000), { inline: false, nonce: "down-0001" });
    expect(await a.next("error")).toEqual({ t: "error", message: "Couldn't save that just now. Try again.", for: "clip", nonce: "down-0001" });
    expect(await chunkRows(id)).toBe(0);
    a.edit(text.id, META, pattern(500));
    expect(await a.next("error")).toMatchObject({ message: "Couldn't save that just now. Try again.", for: "edit", id: text.id });
    // What doesn't need the budget's yes still works, and is told how full the room is.
    a.send({ t: "delete", id: text.id });
    expect((await a.next("deleted")).ids).toEqual([text.id]);
    expect((await a.next("usage", (m) => m.bytes === 0)).bytes).toBe(0);
  });
});

describe("answers that come back after something changed", () => {
  it("doesn't add a clip twice when the same one, sent from another socket, got in while it waited", async () => {
    const id = await createRoom();
    const a = await connect(id);
    await a.synced();
    await inRoom(id, (room, state) => {
      const reserve = room.reserve.bind(room);
      room.reserve = async (...args) => {
        const answer = await reserve(...args);
        // Meanwhile the other socket's copy is stored.
        state.storage.sql.exec("INSERT INTO clips (meta, inline, data, size, by, src, at, nonce) VALUES (?, 1, ?, 100, '', 'other', ?, 'race-0001')", META, pattern(100).buffer, Date.now());
        return answer;
      };
    });
    a.clip(pattern(100), { nonce: "race-0001" });
    const got = await a.next("clip");
    expect(got.clip).toMatchObject({ nonce: "race-0001", from: "other" }); // the one already there
    expect(await clipCount(id)).toBe(1);
  });

  it("says a clip is gone when it was deleted while an edit waited", async () => {
    const id = await createRoom();
    const a = await connect(id);
    const b = await connect(id);
    await a.synced();
    await b.synced();
    a.clip(pattern(100));
    const text = (await b.next("clip")).clip!;
    await inRoom(id, (room, state) => {
      room.reserve = async () => {
        state.storage.sql.exec("DELETE FROM clips WHERE id = ?", text.id);
        return true;
      };
    });
    a.edit(text.id, META, pattern(500));
    expect(await a.next("error")).toEqual({ t: "error", message: "That clip is gone: someone deleted it.", for: "edit", id: text.id });
    expect(b.inbox.some((m) => m.t === "clip")).toBe(false);
  });
});

describe("sockets from before addresses were kept", () => {
  it("still take clips, counted to no address", async () => {
    const id = await createRoom();
    const a = await connect(id, undefined, "198.51.100.62");
    await a.synced();
    await inRoom(id, (_, state) => {
      const s = serverSocket(state, a);
      const { ip: _ip, ...old } = s.deserializeAttachment() as Conn;
      s.serializeAttachment(old);
    });
    const before = await addressRows();
    a.clip(pattern(100), { nonce: "no-ip-0001" });
    expect((await a.next("clip")).clip!.nonce).toBe("no-ip-0001");
    expect(await addressRows()).toEqual(before);
  });

  it("while a socket with an address has what it sends counted", async () => {
    const id = await createRoom();
    const a = await connect(id, undefined, "198.51.100.63");
    await a.synced();
    const before = (await addressRows()).reduce((n, r) => n + r.bytes, 0);
    a.clip(pattern(100), { nonce: "ip-000001" });
    await a.next("clip");
    const after = (await addressRows()).reduce((n, r) => n + r.bytes, 0);
    expect(after - before).toBe(100 + META.length + "ip-000001".length + CLIP_OVERHEAD);
  });
});
