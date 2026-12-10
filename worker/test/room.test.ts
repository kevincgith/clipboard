import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { joinFrame, MAX_FILE_BYTES, MAX_INLINE_BYTES, parseClipFrame, parseEditFrame, parseOp, Refusal } from "../src/model";
import { isAllowedOrigin, roomId } from "../src/index";
import { HELD_BACK_BYTES, MAX_BYTES_PER_ADDRESS, MAX_ROOMS_PER_ADDRESS, MAX_TOTAL_BYTES, NEW_ROOM_MS } from "../src/budget";
import { BIG_CLIP_BYTES, CLIP_TTL_MS, MAX_CLIPS, MAX_INLINE_ROOM_BYTES, ROOM_OVERHEAD, ROOM_TTL_MS, upgrade } from "../src/room";
import { age, BASE, budgetOf, chunkRows, connect, createRoom, download, exists, held, inRoom, META, type Msg, NAME_MAC, NAME_PHONE, newId, ORIGIN, pattern, until } from "./helpers";

const refusal = (frame: ArrayBuffer) => {
  try {
    parseClipFrame(frame);
  } catch (e) {
    if (e instanceof Refusal) return e;
    throw e;
  }
  return null;
};

describe("the model", () => {
  it("reads a clip message: its meta, whether it's inline, and the body", () => {
    const op = parseClipFrame(joinFrame({ t: "clip", nonce: "clip-0001", meta: META, inline: true }, pattern(40)));
    expect(op).toMatchObject({ t: "clip", meta: META, inline: true, nonce: "clip-0001" });
    expect(op!.body.byteLength).toBe(40);
    expect(parseClipFrame(joinFrame({ t: "clip", meta: "not base64!", inline: true }, pattern(40)))).toBeNull();
    expect(parseClipFrame(joinFrame({ t: "clip", meta: META }, pattern(40)))).toBeNull(); // no inline
    expect(parseClipFrame(new Uint8Array([0, 0, 0, 99, 1, 2]).buffer)).toBeNull();
  });

  it("refuses an empty or oversized body, with its nonce", () => {
    expect(refusal(joinFrame({ t: "clip", nonce: "clip-0002", meta: META, inline: true }, pattern(27)))).toMatchObject({ message: "That clip is empty.", nonce: "clip-0002" });
    expect(refusal(joinFrame({ t: "clip", meta: META, inline: true }, new Uint8Array(MAX_INLINE_BYTES + 1)))!.message).toMatch(/too big/);
    expect(refusal(joinFrame({ t: "clip", meta: META, inline: false }, new Uint8Array(MAX_INLINE_BYTES + 1)))).toBeNull(); // a file may be bigger
    expect(refusal(joinFrame({ t: "clip", meta: META, inline: false }, new Uint8Array(MAX_FILE_BYTES + 1)))!.message).toMatch(/up to 20 MB/);
  });

  it("reads an edit: a new meta, and a new body or none", () => {
    expect(parseEditFrame(joinFrame({ t: "edit", id: 4, meta: "bWV0YQ==" }))).toEqual({ t: "edit", id: 4, meta: "bWV0YQ==", body: null });
    expect(parseEditFrame(joinFrame({ t: "edit", id: 4, meta: "bWV0YQ==" }, new Uint8Array(40)))!.body!.byteLength).toBe(40);
    expect(parseEditFrame(joinFrame({ t: "edit", id: 0, meta: "bWV0YQ==" }))).toBeNull();
    expect(parseEditFrame(joinFrame({ t: "edit", id: 4, meta: "not base64!" }))).toBeNull();
    expect(parseEditFrame(joinFrame({ t: "clip", meta: "bWV0YQ==", inline: true }, new Uint8Array(40)))).toBeNull();
    expect(() => parseEditFrame(joinFrame({ t: "edit", id: 4, meta: "bWV0YQ==" }, new Uint8Array(10)))).toThrow(Refusal);
    expect(() => parseEditFrame(joinFrame({ t: "edit", id: 4, meta: "bWV0YQ==" }, new Uint8Array(MAX_INLINE_BYTES + 1)))).toThrow(Refusal);
  });

  it("reads names, deletes and clears, and nothing else", () => {
    expect(parseOp(JSON.stringify({ t: "name", name: NAME_MAC }))).toEqual({ t: "name", name: NAME_MAC });
    expect(parseOp(JSON.stringify({ t: "name", name: "Kevin's Mac" }))).toBeNull(); // must be ciphertext (base64)
    expect(parseOp('{"t":"delete","id":3}')).toEqual({ t: "delete", id: 3 });
    expect(parseOp('{"t":"delete","id":"3"}')).toBeNull();
    expect(parseOp('{"t":"clear"}')).toEqual({ t: "clear" });
    expect(parseOp('{"t":"text","text":"hi"}')).toBeNull(); // plaintext clips are gone
    expect(parseOp("nope")).toBeNull();
    expect(parseOp(JSON.stringify({ t: "title", title: "RmFtaWx5" }))).toEqual({ t: "title", title: "RmFtaWx5" });
    expect(parseOp(JSON.stringify({ t: "title", title: "" }))).toEqual({ t: "title", title: "" });
    expect(parseOp(JSON.stringify({ t: "title", title: "not base64!" }))).toBeNull();
    expect(parseOp(JSON.stringify({ t: "got", got: "Z290IDEy" }))).toEqual({ t: "got", got: "Z290IDEy" });
    for (const got of ["", "got 12", 12, null, "A".repeat(516)]) expect(parseOp(JSON.stringify({ t: "got", got }))).toBeNull();
  });
});

describe("the front door", () => {
  it("allows only the listed origins and localhost", () => {
    expect(isAllowedOrigin("https://app.kevinlhc.com", "https://app.kevinlhc.com")).toBe(true);
    expect(isAllowedOrigin("http://localhost:5000", "")).toBe(true);
    expect(isAllowedOrigin("https://evil.example", "https://app.kevinlhc.com")).toBe(false);
    expect(isAllowedOrigin(null, "https://app.kevinlhc.com")).toBe(false);
  });

  it("takes only 128-bit hex room ids", () => {
    expect(roomId("0123456789abcdef0123456789abcdef")).not.toBeNull();
    expect(roomId("0123456789ABCDEF0123456789ABCDEF")).toBeNull();
    expect(roomId("KQF39E")).toBeNull(); // an old short code
  });

  it("makes a room for a new id, and won't make it twice", async () => {
    const id = await createRoom();
    const again = await SELF.fetch(`${BASE}/rooms`, { method: "POST", headers: { Origin: ORIGIN }, body: JSON.stringify({ id }) });
    expect(again.status).toBe(409);
    const bad = await SELF.fetch(`${BASE}/rooms`, { method: "POST", headers: { Origin: ORIGIN }, body: JSON.stringify({ id: "KQF39E" }) });
    expect(bad.status).toBe(400);
    expect((await SELF.fetch(`${BASE}/rooms`, { method: "POST", headers: { Origin: "https://evil.example" }, body: JSON.stringify({ id: newId() }) })).status).toBe(403);
  });

  it("answers 404 for a room that isn't there, and leaves nothing behind", async () => {
    const id = newId();
    expect(await exists(id)).toBe(false);
    expect((await SELF.fetch(`${BASE}/rooms/${id}/ws`, { headers: { Upgrade: "websocket", Origin: ORIGIN } })).status).toBe(404);
    expect((await SELF.fetch(`${BASE}/rooms/${id}/ws`, { headers: { Origin: ORIGIN } })).status).toBe(426);
    await runInDurableObject(env.ROOMS.getByName(id), async (_, state) => {
      expect([...(await state.storage.list()).keys()]).toEqual([]);
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });
});

describe("a room", () => {
  it("sends a clip to every device the moment it's sent, with its body when it's inline", async () => {
    const id = await createRoom();
    const mac = await connect(id, NAME_MAC);
    expect(await mac.synced()).toEqual([]);
    const phone = await connect(id, NAME_PHONE);
    await phone.synced();
    const { peers } = await mac.next("peers", (m) => m.peers!.length === 2 && m.peers!.some((p) => p.name === NAME_PHONE));
    expect(peers!.map((p) => p.name).sort()).toEqual([NAME_MAC, NAME_PHONE].sort());

    const body = pattern(500);
    mac.clip(body, { nonce: "nonce-0001" });
    const got = await phone.next("clip");
    expect(got.clip).toMatchObject({ meta: META, inline: true, size: 500, by: NAME_MAC, nonce: "nonce-0001" });
    expect(got.body).toEqual(body);
    expect((await mac.next("clip")).clip!.id).toBe(got.clip!.id); // the sender hears it too

    // A device that joins later gets it, body and all.
    const pc = await connect(id);
    const clips = await pc.synced();
    expect(clips.map((m) => m.body)).toEqual([body]);
  });

  it("keeps a file and serves it whole, without sending it to everyone", async () => {
    const id = await createRoom();
    const a = await connect(id, NAME_MAC);
    const b = await connect(id);
    await a.synced();
    await b.synced();
    const body = pattern(2.5 * 1024 * 1024); // three rows
    a.clip(body, { nonce: "file-0003", inline: false });
    const got = await b.next("clip");
    expect(got.clip).toMatchObject({ inline: false, size: body.byteLength, by: NAME_MAC });
    expect(got.body!.byteLength).toBe(0);
    expect(await chunkRows(id)).toBe(3);

    const res = await download(id, got.clip!.id);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(res.headers.get("Content-Disposition")).toBe(`attachment; filename="clip-${got.clip!.id}.bin"`);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(body);

    expect((await download(id, got.clip!.id, null)).status).toBe(403);
    expect((await download(id, got.clip!.id + 99)).status).toBe(404);
  }, 20_000); // (2.5 MB each way through the local runtime: more than the usual 5 s on a busy machine)

  it("doesn't add a clip twice when it's sent again after a dropped connection", async () => {
    const id = await createRoom();
    const a = await connect(id);
    await a.synced();
    a.clip(pattern(100), { nonce: "again-0001" });
    const first = (await a.next("clip")).clip!;
    a.ws.close(1000);
    const b = await connect(id);
    await b.synced();
    b.clip(pattern(100), { nonce: "again-0001" });
    expect((await b.next("clip")).clip!.id).toBe(first.id);
    expect(await (await connect(id)).synced()).toHaveLength(1);
  });

  it("deletes one clip, or all of them, for everyone, with files' rows and the budget", async () => {
    const id = await createRoom();
    const a = await connect(id);
    const b = await connect(id);
    await a.synced();
    await b.synced();
    const before = await budgetOf(), empty = await held(id);
    expect(empty).toBe(ROOM_OVERHEAD); // counted even with nothing in it
    a.clip(pattern(100));
    a.clip(pattern(3000), { inline: false });
    const one = (await b.next("clip")).clip!;
    const file = (await b.next("clip")).clip!;
    const both = await held(id);
    expect(both - empty).toBeGreaterThan(3100); // bodies, and their details too
    // (The room tells the budget after it has sent the clip on: wait for it.)
    expect(await until(budgetOf, (v) => v === before - empty + both)).toBe(before - empty + both);
    b.send({ t: "delete", id: file.id });
    const deleted = await a.next("deleted");
    expect(deleted.ids).toEqual([file.id]);
    expect(deleted.full).toBeUndefined(); // (deleted by someone, not to make room)
    expect(await chunkRows(id)).toBe(0);
    const left = await held(id);
    expect(await until(budgetOf, (v) => v === before - empty + left)).toBe(before - empty + left);
    b.send({ t: "clear" });
    await a.next("cleared");
    expect(await (await connect(id)).synced()).toEqual([]);
    expect(await until(budgetOf, (v) => v === before)).toBe(before);
    expect(one.id).toBeLessThan(file.id);
  });

  it("counts a clip's details as well as its body", async () => {
    const id = await createRoom();
    const a = await connect(id);
    await a.synced();
    const empty = await held(id);
    const bigMeta = "A".repeat(4000);
    a.clip(pattern(28), { meta: bigMeta });
    await a.next("clip");
    expect((await held(id)) - empty).toBeGreaterThanOrEqual(28 + bigMeta.length);
  });

  it("tells every device how full the room is, on opening and after each change", async () => {
    const id = await createRoom();
    const a = await connect(id);
    const room = (await a.next("room")) as Msg & { bytes?: number; maxBytes?: number };
    expect(room.bytes).toBe(0); // the room's own overhead isn't shown
    expect(room.maxBytes).toBe(500 * 1024 * 1024);
    await a.synced();
    const b = await connect(id);
    await b.synced();
    a.clip(pattern(1000));
    const clip = (await b.next("clip")).clip!;
    const after = (await b.next("usage")) as Msg & { bytes: number };
    expect(after.bytes).toBe((await held(id)) - ROOM_OVERHEAD);
    expect(after.bytes).toBeGreaterThan(1000);
    a.send({ t: "delete", id: clip.id });
    expect(((await b.next("usage", (m) => (m as Msg & { bytes: number }).bytes === 0)) as Msg & { bytes: number }).bytes).toBe(0);
  });

  it("keeps up to MAX_CLIPS clips, letting the oldest go", async () => {
    const id = await createRoom();
    // A room already full (put straight in, past the rate limit).
    await runInDurableObject(env.ROOMS.getByName(id), (_, state) => {
      for (let i = 0; i < MAX_CLIPS; i++)
        state.storage.sql.exec("INSERT INTO clips (meta, inline, data, size, by, src, at) VALUES (?, 1, ?, 1, '', 'x', ?)", META, new Uint8Array(1).buffer, Date.now());
    });
    const a = await connect(id);
    const old = await a.synced();
    a.clip(pattern(40));
    expect((await a.next("deleted")).ids).toEqual([old[0].clip!.id]);
    const now = await (await connect(id)).synced();
    expect(now).toHaveLength(MAX_CLIPS);
    expect(now.at(-1)!.clip!.size).toBe(40);
  });

  it("keeps text and pictures within MAX_INLINE_ROOM_BYTES, an edit included", async () => {
    const id = await createRoom();
    const a = await connect(id);
    await a.synced();
    // Nearly full of inline bytes (one big row put straight in), then a small
    // clip edited to be big: the oldest inline clip goes, the edited stays.
    await runInDurableObject(env.ROOMS.getByName(id), (_, state) => {
      state.storage.sql.exec("INSERT INTO clips (meta, inline, data, size, by, src, at) VALUES (?, 1, NULL, ?, '', 'x', ?)", META, MAX_INLINE_ROOM_BYTES - 1000, Date.now());
    });
    const filler = await runInDurableObject(env.ROOMS.getByName(id), (_, state) => state.storage.sql.exec<{ id: number }>("SELECT MAX(id) AS id FROM clips").one().id);
    a.clip(pattern(100));
    const small = (await a.next("clip")).clip!;
    a.ws.send(joinFrame({ t: "edit", id: small.id, meta: META }, pattern(5000)));
    expect((await a.next("deleted")).ids).toEqual([filler]);
    expect((await a.next("clip", (m) => m.clip!.id === small.id)).clip!.size).toBe(5000);
  });

  it("keeps any number of clips under the limits", async () => {
    const id = await createRoom();
    const a = await connect(id);
    const b = await connect(id); // two devices, so neither goes over its own rate
    await a.synced();
    await b.synced();
    for (let i = 0; i < 36; i++) {
      (i % 2 ? b : a).clip(pattern(30 + i));
      await a.next("clip");
    }
    const clips = await (await connect(id)).synced();
    expect(clips).toHaveLength(36);
    expect(clips[0].clip!.size).toBe(30); // the first is still there
  });

  it("turns a clip away when Clipboard as a whole is full, keeping some back for rooms already in use", async () => {
    const id = await createRoom();
    const a = await connect(id);
    await a.synced();
    const budget = env.BUDGET.getByName("all");
    // Full, as far as a room made today goes.
    await budget.record("full-up", MAX_TOTAL_BYTES - HELD_BACK_BYTES - (await budgetOf()) - 1000);
    a.clip(pattern(2000), { nonce: "full-0001", inline: false });
    expect(await a.next("error")).toMatchObject({ message: expect.stringMatching(/out of space/), nonce: "full-0001" });
    expect(await chunkRows(id)).toBe(0);
    a.clip(pattern(500));
    expect((await a.next("clip")).clip!.size).toBe(500);
    // A room made more than a day ago may use what's held back.
    await runInDurableObject(env.ROOMS.getByName(id), async (instance, state) => {
      const meta = (await state.storage.get<{ created: number }>("meta"))!;
      meta.created -= NEW_ROOM_MS;
      await state.storage.put("meta", meta);
      (instance as unknown as { meta: unknown }).meta = meta;
    });
    a.clip(pattern(2000), { nonce: "full-0002", inline: false });
    expect((await a.next("clip")).clip!.nonce).toBe("full-0002");
    // And then that's full too.
    await budget.record("full-up", 0);
    await budget.record("full-up", MAX_TOTAL_BYTES - (await budgetOf()) - 1000);
    a.clip(pattern(2000), { nonce: "full-0003", inline: false });
    expect((await a.next("error")).message).toMatch(/out of space/);
    await budget.record("full-up", 0);
  });

  it("holds each network address to a day's worth of sending", async () => {
    const id = await createRoom();
    const a = await connect(id, undefined, "198.51.100.7");
    const b = await connect(id, undefined, "198.51.100.8");
    await a.synced();
    await b.synced();
    const budget = env.BUDGET.getByName("all");
    // Most of a's day's worth already sent, from another room.
    expect(await budget.reserve("elsewhere", { total: 1, adds: MAX_BYTES_PER_ADDRESS - 1000, address: "198.51.100.7", created: 0 })).toBe(true);
    a.clip(pattern(500), { nonce: "quota-001" });
    expect((await a.next("clip")).clip!.nonce).toBe("quota-001");
    a.clip(pattern(2000), { nonce: "quota-002", inline: false });
    expect(await a.next("error")).toMatchObject({ message: expect.stringMatching(/one network can send in a day/), nonce: "quota-002" });
    // Another address isn't held to a's.
    b.clip(pattern(2000), { nonce: "quota-003", inline: false });
    expect((await b.next("clip", (m) => m.clip!.nonce === "quota-003")).clip!.size).toBe(2000);
    // Nor is a rename that doesn't grow.
    a.ws.send(joinFrame({ t: "edit", id: (await a.next("clip", (m) => m.clip!.nonce === "quota-003")).clip!.id, meta: "YQ==" }));
    expect((await a.next("clip", (m) => m.clip!.meta === "YQ==")).clip!.nonce).toBe("quota-003");
    await budget.record("elsewhere", 0);
  });

  it("lets each network address make only so many rooms a day", async () => {
    const ip = "198.51.100.9";
    const budget = env.BUDGET.getByName("all");
    for (let i = 1; i < MAX_ROOMS_PER_ADDRESS; i++) expect(await budget.allowRoom(ip)).toBe(true);
    const make = (from: string) =>
      SELF.fetch(`${BASE}/rooms`, { method: "POST", headers: { Origin: ORIGIN, "CF-Connecting-IP": from }, body: JSON.stringify({ id: newId() }) });
    expect((await make(ip)).status).toBe(201); // the last of the day's
    const res = await make(ip);
    expect(res.status).toBe(429);
    expect(((await res.json()) as { error: string }).error).toMatch(/today/);
    expect((await make("198.51.100.10")).status).toBe(201);
    // Yesterday's count doesn't stay.
    await runInDurableObject(budget, (b, state) => {
      state.storage.sql.exec("UPDATE addresses SET day = day - 1");
      (b as unknown as { swept: number }).swept = -1; // (as if the day had turned)
    });
    expect((await make(ip)).status).toBe(201);
  });

  it("changes a clip in place for everyone: its meta, and an inline clip's body", async () => {
    const id = await createRoom();
    const a = await connect(id);
    const b = await connect(id);
    await a.synced();
    await b.synced();
    const before = await budgetOf(), empty = await held(id);
    const edit = (clip: number, meta: string, body = new Uint8Array(0)) => a.ws.send(joinFrame({ t: "edit", id: clip, meta }, body));
    a.clip(pattern(100));
    const text = (await b.next("clip")).clip!;
    a.clip(pattern(3000), { inline: false });
    const file = (await b.next("clip")).clip!;
    // A new title only: the body stays.
    edit(text.id, "dGl0bGVk");
    const renamed = await b.next("clip", (m) => m.clip!.id === text.id);
    expect(renamed.clip).toMatchObject({ id: text.id, meta: "dGl0bGVk", size: 100, at: text.at });
    expect([...renamed.body!]).toEqual([...pattern(100)]);
    // A new body: kept, its size counted.
    edit(text.id, "ZWRpdGVk", pattern(250));
    const changed = await b.next("clip", (m) => m.clip!.id === text.id && m.clip!.meta === "ZWRpdGVk");
    expect(changed.clip!.size).toBe(250);
    expect([...changed.body!]).toEqual([...pattern(250)]);
    const now = await held(id);
    expect(await until(budgetOf, (v) => v === before - empty + now)).toBe(before - empty + now); // (the budget hears after the devices do)
    // A file can be renamed, not changed.
    edit(file.id, "cmVuYW1lZA==");
    expect((await b.next("clip", (m) => m.clip!.id === file.id)).clip!.meta).toBe("cmVuYW1lZA==");
    expect(await (await download(id, file.id)).arrayBuffer()).toEqual(pattern(3000).buffer);
    edit(file.id, "cmVuYW1lZA==", pattern(100));
    // (Saying which edit it refused, so the page leaves any other waiting.)
    expect(await a.next("error")).toMatchObject({ message: expect.stringMatching(/renamed, but not changed/), for: "edit", id: file.id });
    // Still one of each, in their places.
    const clips = await (await connect(id)).synced();
    expect(clips.map((m) => [m.clip!.id, m.clip!.meta])).toEqual([[text.id, "ZWRpdGVk"], [file.id, "cmVuYW1lZA=="]]);
    // A clip that's gone.
    b.send({ t: "delete", id: text.id });
    await a.next("deleted");
    edit(text.id, "bGF0ZQ==");
    expect(await a.next("error")).toMatchObject({ message: expect.stringMatching(/gone/), for: "edit", id: text.id });
  });

  it("leaves a file let go while a rename waited as it is", async () => {
    const id = await createRoom();
    const a = await connect(id);
    await a.synced();
    a.clip(pattern(3000), { inline: false });
    const file = (await a.next("clip")).clip!;
    // The budget's answer comes after the room has let the file's body go
    // (as its weekly check would).
    await runInDurableObject(env.ROOMS.getByName(id), (instance, state) => {
      const room = instance as unknown as { reserve(): Promise<true | string> };
      room.reserve = async () => {
        state.storage.sql.exec("UPDATE clips SET size = 0 WHERE id = ?", file.id);
        state.storage.sql.exec("DELETE FROM chunks WHERE clip = ?", file.id);
        return true;
      };
    });
    a.ws.send(joinFrame({ t: "edit", id: file.id, meta: "YSBsb25nZXIgbmFtZSwgc28gaXQgZ3Jvd3M=" }));
    expect((await a.next("clip", (m) => m.clip!.id === file.id)).clip).toMatchObject({ meta: "YSBsb25nZXIgbmFtZSwgc28gaXQgZ3Jvd3M=", size: 0 });
  });

  it("passes on what a device has received (sealed) to the others only, keeping nothing", async () => {
    const id = await createRoom();
    const mac = await connect(id, NAME_MAC);
    const phone = await connect(id, NAME_PHONE);
    await mac.synced();
    await phone.synced();
    phone.send({ t: "got", got: "Z290IDEy" });
    expect(await mac.next("got")).toEqual({ t: "got", got: "Z290IDEy" });
    mac.send({ t: "title", title: "" }); // (anything after it, to show the phone wasn't sent its own)
    await phone.next("title");
    expect(phone.inbox.some((m) => m.t === "got")).toBe(false);
    // Nothing of it is kept: a device opening the room later isn't told.
    const later = await connect(id);
    await later.synced();
    expect(later.inbox.some((m) => m.t === "got")).toBe(false);
  });

  it("keeps the room's name and tells every device, now and later", async () => {
    const id = await createRoom();
    const a = await connect(id);
    const b = await connect(id);
    await a.synced();
    await b.synced();
    a.send({ t: "title", title: "RmFtaWx5" });
    expect(await b.next("title")).toEqual({ t: "title", title: "RmFtaWx5" });
    expect(await a.next("title")).toEqual({ t: "title", title: "RmFtaWx5" });
    const c = await connect(id);
    expect(await c.next("room")).toMatchObject({ title: "RmFtaWx5" });
    b.send({ t: "title", title: "" });
    expect((await a.next("title", (m) => (m as { title?: string }).title === "")).t).toBe("title");
    a.send({ t: "title", title: "A".repeat(600) });
    expect(await a.next("error")).toMatchObject({ message: expect.stringMatching(/understood/), for: "title" });
  });

  it("refuses what it can't take, says why, and stays open", async () => {
    const id = await createRoom();
    const a = await connect(id);
    await a.synced();
    a.clip(pattern(10), { nonce: "empty-0001" });
    expect(await a.next("error")).toMatchObject({ message: "That clip is empty.", nonce: "empty-0001" });
    a.send({ t: "text", text: "plaintext" });
    expect((await a.next("error")).message).toMatch(/understood/);
    a.send({ t: "ping" });
    await a.next("pong");
    expect(a.closed).toBeNull();
  });

  it("asks a device sending too fast to slow down", async () => {
    const id = await createRoom();
    const a = await connect(id);
    await a.synced();
    for (let i = 0; i < 30; i++) a.send({ t: "name", name: NAME_MAC });
    expect(await a.next("error")).toMatchObject({ message: expect.stringMatching(/Slow down/), for: "name" });
    // An edit refused for going too fast says which clip it was for.
    a.ws.send(joinFrame({ t: "edit", id: 42, meta: META }));
    expect(await a.next("error", (m) => (m as { for?: string }).for === "edit")).toMatchObject({ id: 42 });
  });

  // (A clip is sent back before the room is marked as used for it: wait for that.)
  const usedSince = (id: string, at: number) => until(() => inRoom(id, (room) => room.meta!.used), (used) => used >= at);

  it("empties a big file once the room has gone a week unused, leaving a note; keeps small clips", async () => {
    const id = await createRoom();
    const a = await connect(id);
    await a.synced();
    a.clip(pattern(100)); // text: kept
    const text = (await a.next("clip")).clip!;
    a.clip(pattern(3000), { inline: false }); // a small file: kept
    await a.next("clip");
    a.clip(pattern(BIG_CLIP_BYTES + 1), { inline: false }); // a big file
    const big = (await a.next("clip")).clip!;
    await usedSince(id, big.at);
    const stub = env.ROOMS.getByName(id);
    const sizes = () => inRoom(id, (_, state) => state.storage.sql.exec<{ size: number }>("SELECT size FROM clips ORDER BY id").toArray().map((r) => r.size));
    await age(id, CLIP_TTL_MS - 60_000);
    await runDurableObjectAlarm(stub);
    expect(await sizes()).toEqual([100, 3000, BIG_CLIP_BYTES + 1]);
    await age(id, 120_000);
    await runDurableObjectAlarm(stub);
    // Everyone is told: the clip stays, its meta (its name) too, with nothing in it.
    const note = await a.next("clip", (m) => m.clip!.id === big.id);
    expect(note.clip).toMatchObject({ id: big.id, meta: big.meta, size: 0 });
    expect((await download(id, big.id)).status).toBe(404);
    const clips = await (await connect(id)).synced();
    expect(clips.map((m) => [m.clip!.id, m.clip!.size])).toEqual([[text.id, 100], [text.id + 1, 3000], [big.id, 0]]);
    expect(await chunkRows(id)).toBe(1); // the small file's one row
    // Older still: the small ones stay while the room is in use.
    await age(id, CLIP_TTL_MS * 3);
    await runDurableObjectAlarm(stub);
    expect(await (await connect(id)).synced()).toHaveLength(3);
  });

  it("starts a big file's week again each time the room is used", async () => {
    const id = await createRoom();
    const a = await connect(id);
    await a.synced();
    a.clip(pattern(BIG_CLIP_BYTES + 1), { inline: false });
    const big = (await a.next("clip")).clip!;
    await usedSince(id, big.at);
    const stub = env.ROOMS.getByName(id);
    const size = () => inRoom(id, (_, state) => state.storage.sql.exec<{ size: number }>("SELECT size FROM clips WHERE id = ?", big.id).one().size);
    // Six days on, the room is opened: the week starts again...
    await age(id, CLIP_TTL_MS - 24 * 3600_000);
    await (await connect(id)).synced();
    await age(id, 2 * 24 * 3600_000); // (eight days after it was sent)
    await runDurableObjectAlarm(stub);
    expect(await size()).toBe(BIG_CLIP_BYTES + 1);
    // ...and sending to it does too.
    await age(id, CLIP_TTL_MS - 24 * 3600_000);
    a.clip(pattern(100));
    await usedSince(id, (await a.next("clip")).clip!.at);
    await age(id, 2 * 24 * 3600_000);
    await runDurableObjectAlarm(stub);
    expect(await size()).toBe(BIG_CLIP_BYTES + 1);
    // A week with nobody opening it or sending to it: its body goes.
    await age(id, CLIP_TTL_MS);
    await runDurableObjectAlarm(stub);
    expect(await size()).toBe(0);
    expect((await download(id, big.id)).status).toBe(404);
  });

  it("removes a room and everything in it 30 days after it was last used, but not while it's open", async () => {
    const start = await budgetOf();
    const id = await createRoom();
    const stub = env.ROOMS.getByName(id);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const a = await connect(id);
    await a.synced();
    a.clip(pattern(100));
    a.clip(pattern(3000), { inline: false });
    await a.next("clip");
    await a.next("clip");
    const had = await held(id);
    // (The budget hears of the clips after the device does: wait for it.)
    const before = await until(budgetOf, (v) => v === start + had);
    await age(id, ROOM_TTL_MS + 60_000);
    await runDurableObjectAlarm(stub);
    expect(await exists(id)).toBe(true); // still open
    a.ws.close(1000, "done");
    await new Promise((r) => setTimeout(r, 50));
    await runDurableObjectAlarm(stub);
    expect(await exists(id)).toBe(false);
    expect(await budgetOf()).toBe(before - had);
    expect(await runDurableObjectAlarm(stub)).toBe(false);
    await runInDurableObject(stub, async (_, state) => expect([...(await state.storage.list()).keys()]).toEqual([]));
  });

  it("wipes a room from before encryption, readable clips and all", async () => {
    await runInDurableObject(env.ROOMS.getByName("OLDRM3"), async (_, state) => {
      state.storage.sql.exec("CREATE TABLE clips (id INTEGER PRIMARY KEY, kind TEXT, body TEXT, name TEXT)");
      state.storage.sql.exec("INSERT INTO clips (kind, body) VALUES ('text', 'a readable secret')");
      await state.storage.put("meta", { code: "OLDRM3", created: 1, used: 1, v: 2 });
      await state.storage.setAlarm(Date.now() + 60_000);
      expect(await upgrade(state.storage)).toEqual({ meta: null, wiped: "OLDRM3" });
      expect([...(await state.storage.list()).keys()]).toEqual([]);
      expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'clips'").one().n).toBe(0);
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });
});
