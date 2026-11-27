import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { cleanFileName, cleanMime, cleanName, MAX_FILE_BYTES, MAX_IMAGE_CHARS, MAX_TEXT_BYTES, parseFileFrame, parseOp, Refusal, type Clip } from "../src/model";
import { isAllowedOrigin, normalizeCode, randomCode } from "../src/index";
import { MAX_TOTAL_BYTES } from "../src/budget";
import { CLIP_TTL_MS, MAX_CLIPS, ROOM_TTL_MS, upgrade } from "../src/room";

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

// A file message: a 4-byte length, the JSON head, then the file.
function fileFrame(head: object, bytes: Uint8Array): ArrayBuffer {
  const h = new TextEncoder().encode(JSON.stringify(head));
  const out = new Uint8Array(4 + h.byteLength + bytes.byteLength);
  new DataView(out.buffer).setUint32(0, h.byteLength);
  out.set(h, 4);
  out.set(bytes, 4 + h.byteLength);
  return out.buffer;
}
// Bytes that aren't all the same, so a chunk in the wrong place would show.
const pattern = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + (i >> 12)) & 255);
const download = (code: string, id: number, origin: string | null = ORIGIN) =>
  SELF.fetch(`${BASE}/rooms/${code}/files/${id}`, { headers: origin ? { Origin: origin } : {} });
const chunkRows = (code: string) =>
  runInDurableObject(env.ROOMS.getByName(code), (_, state) => state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM chunks").one().n);
const budgetOf = () => env.BUDGET.getByName("all").total();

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

describe("files", () => {
  it("reads a file message, and refuses empty or oversized ones with their nonce", () => {
    const op = parseFileFrame(fileFrame({ t: "file", nonce: "file-0001", name: "Report Q3.pdf", mime: "application/pdf" }, pattern(10)));
    expect(op).toMatchObject({ t: "file", name: "Report Q3.pdf", mime: "application/pdf", nonce: "file-0001" });
    expect(op!.bytes.byteLength).toBe(10);
    const refused = (bytes: Uint8Array) => {
      try {
        parseFileFrame(fileFrame({ t: "file", nonce: "file-0002", name: "x" }, bytes));
      } catch (e) {
        return e as Refusal;
      }
      return null;
    };
    expect(refused(new Uint8Array(0))).toMatchObject({ message: "That file is empty.", nonce: "file-0002" });
    expect(refused(new Uint8Array(MAX_FILE_BYTES + 1))!.message).toMatch(/up to 20 MB/);
    expect(parseFileFrame(new Uint8Array([0, 0, 0, 99, 1, 2]).buffer)).toBeNull();
    expect(parseFileFrame(fileFrame({ t: "text" }, pattern(3)))).toBeNull();
  });

  it("cleans file names and types", () => {
    expect(cleanFileName("../../etc/passwd")).toBe(".. .. etc passwd");
    expect(cleanFileName("a\u0000b.txt")).toBe("a b.txt");
    expect(cleanFileName("...")).toBe("file");
    expect(cleanFileName(42)).toBe("file");
    expect(cleanMime("Text/HTML")).toBe("text/html");
    expect(cleanMime("not a type")).toBe("application/octet-stream");
  });

  it("tells every device about a file, and serves it whole as a download", async () => {
    const code = await createRoom();
    const a = await connect(code, "Mac");
    const b = await connect(code, "iPhone");
    await a.synced();
    await b.synced();
    const bytes = pattern(2.5 * 1024 * 1024); // three rows
    a.ws.send(fileFrame({ t: "file", nonce: "file-0003", name: "Photos 2026.zip", mime: "application/zip" }, bytes));
    const clip = (await b.next("clip")).clip!;
    expect(clip).toMatchObject({ kind: "file", name: "Photos 2026.zip", mime: "application/zip", size: bytes.byteLength, by: "Mac", nonce: "file-0003" });
    expect(await chunkRows(code)).toBe(3);

    const res = await download(code, clip.id);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(res.headers.get("Content-Disposition")).toBe(`attachment; filename="Photos 2026.zip"; filename*=UTF-8''Photos%202026.zip`);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);

    expect((await download(code, clip.id, null)).status).toBe(403);
    expect((await download(code, clip.id, "https://evil.example")).status).toBe(403);
    expect((await download(code, clip.id + 99)).status).toBe(404);
  });

  it("keeps a file sent again after a dropped connection once", async () => {
    const code = await createRoom();
    const a = await connect(code);
    await a.synced();
    const frame = fileFrame({ t: "file", nonce: "file-0004", name: "a.bin" }, pattern(1500));
    a.ws.send(frame);
    const first = (await a.next("clip")).clip!;
    a.ws.send(frame);
    expect((await a.next("clip")).clip!.id).toBe(first.id);
    expect(await chunkRows(code)).toBe(1);
  });

  it("deletes a file's rows with it, and counts what's left in the budget", async () => {
    const code = await createRoom();
    const a = await connect(code);
    await a.synced();
    const before = await budgetOf();
    a.ws.send(fileFrame({ t: "file", nonce: "file-0005", name: "a.bin" }, pattern(3000)));
    const clip = (await a.next("clip")).clip!;
    expect(await budgetOf()).toBe(before + 3000);
    a.send({ t: "delete", id: clip.id });
    await a.next("deleted");
    expect(await chunkRows(code)).toBe(0);
    expect(await budgetOf()).toBe(before);
    expect((await download(code, clip.id)).status).toBe(404);
  });

  it("turns a file away when Clipboard as a whole is full", async () => {
    const code = await createRoom();
    const a = await connect(code);
    await a.synced();
    const budget = env.BUDGET.getByName("all");
    await budget.record("FULLUP", MAX_TOTAL_BYTES - (await budgetOf()) - 1000);
    a.ws.send(fileFrame({ t: "file", nonce: "file-0006", name: "big.bin" }, pattern(2000)));
    expect(await a.next("error")).toMatchObject({ message: expect.stringMatching(/out of space/), nonce: "file-0006" });
    expect(await chunkRows(code)).toBe(0);
    a.ws.send(fileFrame({ t: "file", nonce: "file-0007", name: "small.bin" }, pattern(500)));
    expect((await a.next("clip")).clip).toMatchObject({ name: "small.bin" });
    await budget.record("FULLUP", 0);
  });

  it("brings a room made before files up to date", async () => {
    await runInDurableObject(env.ROOMS.getByName("OLDRM3"), async (_, state) => {
      state.storage.sql.exec(`CREATE TABLE clips (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, body TEXT NOT NULL, mime TEXT, w INTEGER, h INTEGER,
        by TEXT NOT NULL, src TEXT NOT NULL, at INTEGER NOT NULL, size INTEGER NOT NULL, nonce TEXT UNIQUE)`);
      state.storage.sql.exec("INSERT INTO clips (kind, body, by, src, at, size) VALUES ('text', 'kept', 'Mac', 'x', 1, 4)");
      await state.storage.put("meta", { code: "OLDRM3", created: 1, used: 1 });
      expect(await upgrade(state.storage)).toMatchObject({ code: "OLDRM3", v: 2 });
      state.storage.sql.exec("INSERT INTO clips (kind, body, name, by, src, at, size) VALUES ('file', '', 'a.txt', 'Mac', 'x', 2, 1)");
      state.storage.sql.exec("INSERT INTO chunks (clip, seq, data) VALUES (2, 0, ?)", new Uint8Array([1]).buffer);
      expect(state.storage.sql.exec("SELECT body FROM clips WHERE id = 1").one().body).toBe("kept");
      expect(await upgrade(state.storage)).toMatchObject({ v: 2 }); // and again is a no-op
    });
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
