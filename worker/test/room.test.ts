import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { cleanName, MAX_IMAGE_CHARS, MAX_TEXT_BYTES, parseOp, Refusal, type Clip } from "../src/model";
import { isAllowedOrigin, normalizeCode, randomCode } from "../src/index";
import { CLIP_TTL_MS, MAX_CLIPS, ROOM_TTL_MS } from "../src/room";

const ORIGIN = "http://localhost:8791";
const BASE = "https://room.test";
// A 1x1 PNG.
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

type Msg = { t: string; clip?: Clip; ids?: number[]; message?: string; nonce?: string; you?: string; peers?: { id: string; name: string }[] };

async function createRoom(origin = ORIGIN) {
  const res = await SELF.fetch(`${BASE}/rooms`, { method: "POST", headers: { Origin: origin } });
  expect(res.status).toBe(201);
  return ((await res.json()) as { code: string }).code;
}

class Client {
  inbox: Msg[] = [];
  closed: number | null = null;
  private wake: (() => void) | null = null;
  constructor(readonly ws: WebSocket) {
    ws.addEventListener("message", (e) => {
      this.inbox.push(JSON.parse(e.data as string));
      this.wake?.();
    });
    ws.addEventListener("close", (e) => {
      this.closed = e.code;
      this.wake?.();
    });
    ws.accept();
  }
  send(m: object) {
    this.ws.send(JSON.stringify(m));
  }
  async next(t: string, ok: (m: Msg) => boolean = () => true): Promise<Msg> {
    const deadline = Date.now() + 2000;
    for (;;) {
      const i = this.inbox.findIndex((m) => m.t === t && ok(m));
      if (i >= 0) return this.inbox.splice(i, 1)[0];
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`no ${t}: ${JSON.stringify(this.inbox).slice(0, 500)}`);
      await new Promise<void>((r) => {
        this.wake = r;
        setTimeout(r, left);
      });
    }
  }
  // Everything up to "synced": the clips the room sent on connecting.
  async synced(): Promise<Clip[]> {
    await this.next("synced");
    const clips = this.inbox.filter((m) => m.t === "clip").map((m) => m.clip!);
    this.inbox = this.inbox.filter((m) => m.t !== "clip");
    return clips;
  }
}

async function connect(code: string, name?: string) {
  const res = await SELF.fetch(`${BASE}/rooms/${code}/ws`, { headers: { Upgrade: "websocket", Origin: ORIGIN } });
  expect(res.status).toBe(101);
  const c = new Client(res.webSocket!);
  if (name) c.send({ t: "name", name });
  return c;
}

const exists = async (code: string) => (await SELF.fetch(`${BASE}/rooms/${code}`, { headers: { Origin: ORIGIN } })).status === 200;

// Make everything in a room look `ms` older.
async function age(code: string, ms: number) {
  await runInDurableObject(env.ROOMS.getByName(code), async (_, state) => {
    state.storage.sql.exec("UPDATE clips SET at = at - ?", ms);
    const meta = (await state.storage.get<{ used: number }>("meta"))!;
    meta.used -= ms;
    await state.storage.put("meta", meta);
  });
  // The Room keeps meta in memory too: let it read the aged one.
  await runInDurableObject(env.ROOMS.getByName(code), async (instance, state) => {
    (instance as unknown as { meta: unknown }).meta = await state.storage.get("meta");
  });
}

const refusal = (frame: object) => {
  try {
    parseOp(JSON.stringify(frame));
  } catch (e) {
    if (e instanceof Refusal) return e.message;
    throw e;
  }
  return null;
};

describe("the model", () => {
  it("takes text as it is, and refuses empty or oversized text", () => {
    expect(parseOp(JSON.stringify({ t: "text", text: "  two\nlines\t ", nonce: "abcdefgh" }))).toEqual({ t: "text", text: "  two\nlines\t ", nonce: "abcdefgh" });
    expect(parseOp(JSON.stringify({ t: "text", text: "hi", nonce: "bad nonce!" }))).toEqual({ t: "text", text: "hi", nonce: undefined });
    expect(refusal({ t: "text", text: " \n " })).toMatch(/nothing/);
    expect(refusal({ t: "text", text: "é".repeat(MAX_TEXT_BYTES / 2) })).toBeNull(); // 2 bytes each: exactly the limit
    expect(refusal({ t: "text", text: "é".repeat(MAX_TEXT_BYTES / 2) + "x" })).toMatch(/256 KB/);
  });

  it("takes an image only if its bytes are the type it says", () => {
    expect(parseOp(JSON.stringify({ t: "image", mime: "image/png", data: PNG, w: 1, h: 1 }))).toMatchObject({ t: "image", mime: "image/png", w: 1 });
    expect(refusal({ t: "image", mime: "image/jpeg", data: PNG, w: 1, h: 1 })).toMatch(/couldn't be read/);
    expect(refusal({ t: "image", mime: "image/png", data: "not base64!", w: 1, h: 1 })).toMatch(/couldn't be read/);
    expect(refusal({ t: "image", mime: "image/png", data: "A".repeat(MAX_IMAGE_CHARS + 4), w: 1, h: 1 })).toMatch(/too big/);
    expect(parseOp(JSON.stringify({ t: "image", mime: "image/svg+xml", data: PNG, w: 1, h: 1 }))).toBeNull();
    expect(parseOp(JSON.stringify({ t: "image", mime: "image/png", data: PNG, w: 0, h: 1 }))).toBeNull();
  });

  it("cleans names and reads the other messages", () => {
    expect(cleanName("  Kevin's   <b>Mac</b>\u0000 ")).toBe("Kevin's b Mac /b");
    expect(cleanName("x".repeat(50))).toHaveLength(30);
    expect(parseOp('{"t":"name","name":"\\u0007"}')).toEqual({ t: "name", name: "Someone" });
    expect(parseOp('{"t":"delete","id":3}')).toEqual({ t: "delete", id: 3 });
    expect(parseOp('{"t":"delete","id":"3"}')).toBeNull();
    expect(parseOp('{"t":"clear"}')).toEqual({ t: "clear" });
    expect(parseOp("nope")).toBeNull();
    expect(parseOp('{"t":"what"}')).toBeNull();
  });
});

describe("the front door", () => {
  it("allows only the listed origins and localhost", () => {
    expect(isAllowedOrigin("https://app.kevinlhc.com", "https://app.kevinlhc.com")).toBe(true);
    expect(isAllowedOrigin("http://localhost:5000", "")).toBe(true);
    expect(isAllowedOrigin("https://evil.example", "https://app.kevinlhc.com")).toBe(false);
    expect(isAllowedOrigin("https://app.kevinlhc.com/", "https://app.kevinlhc.com")).toBe(false);
    expect(isAllowedOrigin(null, "https://app.kevinlhc.com")).toBe(false);
  });

  it("reads codes loosely and makes only good ones", () => {
    expect(normalizeCode("kqf-39e")).toBe("KQF39E");
    expect(normalizeCode("KQF 39")).toBeNull();
    expect(normalizeCode("KQF390")).toBeNull(); // 0 isn't in the alphabet
    for (let i = 0; i < 50; i++) expect(normalizeCode(randomCode())).not.toBeNull();
  });

  it("turns away other sites, and answers 404 for a room that isn't there", async () => {
    expect((await SELF.fetch(`${BASE}/rooms`, { method: "POST", headers: { Origin: "https://evil.example" } })).status).toBe(403);
    expect((await SELF.fetch(`${BASE}/rooms/KQF39E`, { headers: { Origin: ORIGIN } })).status).toBe(404);
    expect((await SELF.fetch(`${BASE}/rooms/KQF39E/ws`, { headers: { Upgrade: "websocket", Origin: ORIGIN } })).status).toBe(404);
    expect((await SELF.fetch(`${BASE}/rooms/KQF39E/ws`, { headers: { Origin: ORIGIN } })).status).toBe(426);
  });

  it("leaves nothing behind when a code is looked up", async () => {
    expect(await exists("KQF39E")).toBe(false);
    await runInDurableObject(env.ROOMS.getByName("KQF39E"), async (_, state) => {
      expect([...(await state.storage.list()).keys()]).toEqual([]);
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });
});

describe("a room", () => {
  it("sends a clip to every device the moment it's pasted", async () => {
    const code = await createRoom();
    const mac = await connect(code, "Mac");
    expect(await mac.synced()).toEqual([]);
    const phone = await connect(code, "iPhone");
    await phone.synced();
    const { peers } = await mac.next("peers", (m) => m.peers!.length === 2 && m.peers!.some((p) => p.name === "iPhone"));
    expect(peers!.map((p) => p.name).sort()).toEqual(["Mac", "iPhone"]);

    mac.send({ t: "text", nonce: "nonce-0001", text: "hello from the Mac" });
    const got = (await phone.next("clip")).clip!;
    expect(got).toMatchObject({ kind: "text", text: "hello from the Mac", by: "Mac", nonce: "nonce-0001" });
    expect((await mac.next("clip")).clip!.id).toBe(got.id); // the sender hears it too

    phone.send({ t: "image", nonce: "nonce-0002", mime: "image/png", data: PNG, w: 1, h: 1 });
    expect((await mac.next("clip")).clip).toMatchObject({ kind: "image", mime: "image/png", data: PNG, by: "iPhone" });

    // A device that joins later gets both, oldest first.
    const pc = await connect(code);
    expect((await pc.synced()).map((c) => c.kind)).toEqual(["text", "image"]);
  });

  it("doesn't add a clip twice when it's sent again after a dropped connection", async () => {
    const code = await createRoom();
    const a = await connect(code);
    await a.synced();
    a.send({ t: "text", nonce: "again-0001", text: "once" });
    const first = (await a.next("clip")).clip!;
    a.ws.close(1000);
    const b = await connect(code);
    await b.synced();
    b.send({ t: "text", nonce: "again-0001", text: "once" });
    expect((await b.next("clip")).clip!.id).toBe(first.id);
    const c = await connect(code);
    expect(await c.synced()).toHaveLength(1);
  });

  it("deletes one clip, or all of them, for everyone", async () => {
    const code = await createRoom();
    const a = await connect(code);
    const b = await connect(code);
    await a.synced();
    await b.synced();
    a.send({ t: "text", text: "one" });
    a.send({ t: "text", text: "two" });
    const one = (await b.next("clip")).clip!;
    await b.next("clip");
    b.send({ t: "delete", id: one.id });
    expect((await a.next("deleted")).ids).toEqual([one.id]);
    b.send({ t: "clear" });
    await a.next("cleared");
    const c = await connect(code);
    expect(await c.synced()).toEqual([]);
  });

  it(`keeps only the newest ${MAX_CLIPS} clips`, async () => {
    const code = await createRoom();
    // Two devices, so neither goes over its own rate (bursts of 20).
    const a = await connect(code);
    const b = await connect(code);
    await a.synced();
    await b.synced();
    for (let i = 0; i <= MAX_CLIPS; i++) {
      (i % 2 ? b : a).send({ t: "text", text: `clip ${i}` });
      await a.next("clip"); // one at a time, so they're in order
    }
    const c = await connect(code);
    const clips = await c.synced();
    expect(clips).toHaveLength(MAX_CLIPS);
    expect(clips[0]).toMatchObject({ text: "clip 1" });
  });

  it("refuses what it can't take, says why, and stays open", async () => {
    const code = await createRoom();
    const a = await connect(code);
    await a.synced();
    a.send({ t: "text", nonce: "empty-0001", text: "   " });
    expect(await a.next("error")).toMatchObject({ message: "There's nothing to send.", nonce: "empty-0001" });
    a.send({ t: "what" });
    expect((await a.next("error")).message).toMatch(/understood/);
    a.send({ t: "ping" });
    await a.next("pong");
    expect(a.closed).toBeNull();
  });

  it("asks a device sending too fast to slow down", async () => {
    const code = await createRoom();
    const a = await connect(code);
    await a.synced();
    for (let i = 0; i < 30; i++) a.send({ t: "name", name: `n${i}` });
    expect((await a.next("error")).message).toMatch(/Slow down/);
  });

  it("deletes clips a day after they're posted", async () => {
    const code = await createRoom();
    const a = await connect(code);
    await a.synced();
    a.send({ t: "text", text: "old" });
    await a.next("clip");
    const stub = env.ROOMS.getByName(code);
    await age(code, CLIP_TTL_MS - 60_000);
    await runDurableObjectAlarm(stub);
    expect(await (await connect(code)).synced()).toHaveLength(1);
    await age(code, 120_000);
    await runDurableObjectAlarm(stub);
    expect((await a.next("deleted")).ids).toHaveLength(1);
    expect(await (await connect(code)).synced()).toEqual([]);
  });

  it("removes an empty room 30 days after it was last used, but not while it's open", async () => {
    const code = await createRoom();
    const stub = env.ROOMS.getByName(code);
    expect(await runDurableObjectAlarm(stub)).toBe(true); // just made: the alarm looks and leaves it
    expect(await exists(code)).toBe(true);
    const a = await connect(code);
    await a.synced();
    await age(code, ROOM_TTL_MS + 60_000);
    await runDurableObjectAlarm(stub);
    expect(await exists(code)).toBe(true); // still open
    a.ws.close(1000, "done");
    await new Promise((r) => setTimeout(r, 50));
    await runDurableObjectAlarm(stub);
    expect(await exists(code)).toBe(false);
    expect(await runDurableObjectAlarm(stub)).toBe(false); // and it leaves no alarm behind
    await runInDurableObject(stub, async (_, state) => expect([...(await state.storage.list()).keys()]).toEqual([]));
  });
});
