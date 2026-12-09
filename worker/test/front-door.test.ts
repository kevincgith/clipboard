// The Worker's front door (src/index.ts): every route and method, the Origin
// check and CORS, room ids, request bodies, and the per-address rate limits.

import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker, { isAllowedOrigin, roomId, type Env } from "../src/index";
import { BASE, connect, createRoom, exists, newId, ORIGIN, pattern } from "./helpers";

const post = (body: BodyInit | null, headers: Record<string, string> = {}) =>
  SELF.fetch(`${BASE}/rooms`, { method: "POST", headers: { Origin: ORIGIN, ...headers }, body });
const lookup = (id: string, init: RequestInit = {}, origin: string | null = ORIGIN) =>
  SELF.fetch(`${BASE}/rooms/${id}`, { ...init, headers: { ...(origin && { Origin: origin }), ...(init.headers as Record<string, string>) } });
const upgrade = (id: string, headers: Record<string, string> = {}) =>
  SELF.fetch(`${BASE}/rooms/${id}/ws`, { headers: { Upgrade: "websocket", Origin: ORIGIN, ...headers } });
const fileOf = (id: string, clip: number | string, init: RequestInit = {}, origin: string | null = ORIGIN) =>
  SELF.fetch(`${BASE}/rooms/${id}/files/${clip}`, { ...init, headers: { ...(origin && { Origin: origin }), ...(init.headers as Record<string, string>) } });
const errorOf = async (res: Response) => ((await res.json()) as { error: string }).error;

// A stream with no Content-Length, delivered in these pieces.
const streamOf = (...pieces: string[]) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (const p of pieces) c.enqueue(new TextEncoder().encode(p));
      c.close();
    },
  });

// The Worker called directly, with its rate limits swapped for these.
// (A Request made here has no `cf` properties, as one from Cloudflare's
// edge would; the Worker doesn't read them.)
type Incoming = Parameters<typeof worker.fetch>[0];
const call = (request: Request, e: Env = env) => worker.fetch(request as Incoming, e);
const withLimits = (request: Request, limits: Partial<Pick<Env, "CREATE_LIMIT" | "OPEN_LIMIT" | "DOWNLOAD_LIMIT">>) => call(request, { ...env, ...limits });
const refuseAll: RateLimit = { limit: async () => ({ success: false }) };
const broken: RateLimit = {
  limit: async () => {
    throw new Error("rate limiter unavailable");
  },
};
const ipHeaders = (ip: string) => ({ Origin: ORIGIN, "CF-Connecting-IP": ip });

describe("which pages may use it", () => {
  it("allows the listed origins exactly, and localhost on any port", () => {
    const list = "https://app.kevinlhc.com";
    expect(isAllowedOrigin("https://app.kevinlhc.com", list)).toBe(true);
    for (const local of ["http://localhost:8791", "https://localhost", "http://127.0.0.1:5000", "http://[::1]:8080"]) expect(isAllowedOrigin(local, "")).toBe(true);
    // Not quite the listed one.
    for (const near of [
      "https://app.kevinlhc.com/",
      "https://app.kevinlhc.com:443",
      "HTTPS://APP.KEVINLHC.COM",
      "http://app.kevinlhc.com",
      "https://app.kevinlhc.com.evil.example",
      "https://evil.app.kevinlhc.com",
      "https://app.kevinlhc.com/rooms",
    ])
      expect(isAllowedOrigin(near, list), near).toBe(false);
  });

  it("turns away what isn't an origin at all", () => {
    for (const bad of [null, "", "null", "not a url", "localhost:8791", "//localhost", "http://localhost:8791/page", "http://localhost.evil.example"])
      expect(isAllowedOrigin(bad, "https://app.kevinlhc.com"), String(bad)).toBe(false);
  });

  it("allows localhost only over http(s)", () => {
    expect(isAllowedOrigin("ws://localhost:8791", "")).toBe(false);
    expect(isAllowedOrigin("ftp://localhost", "")).toBe(false);
    expect(isAllowedOrigin("file://localhost", "")).toBe(false);
  });

  it("reads a comma-separated list, spaces and empty entries and all", () => {
    const list = " https://a.example , ,https://b.example,";
    expect(isAllowedOrigin("https://a.example", list)).toBe(true);
    expect(isAllowedOrigin("https://b.example", list)).toBe(true);
    expect(isAllowedOrigin("https://c.example", list)).toBe(false);
    expect(isAllowedOrigin("https://c.example", "")).toBe(false);
  });
});

describe("room ids", () => {
  it("are exactly 32 lowercase hex characters", () => {
    expect(roomId("a".repeat(32))).toBe("a".repeat(32));
    for (const bad of ["a".repeat(31), "a".repeat(33), "g".repeat(32), ` ${"a".repeat(31)}`, `${"a".repeat(32)}\n`, "", 42, null, undefined, ["a".repeat(32)], { id: "a".repeat(32) }])
      expect(roomId(bad)).toBeNull();
  });
});

describe("the health check and unknown paths", () => {
  it("answers /health with ok, from anywhere", async () => {
    const res = await SELF.fetch(`${BASE}/health`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
  });

  it("answers 404 for anything it doesn't serve", async () => {
    const id = newId();
    for (const path of ["/", "/room", "/rooms/", `/rooms/${id}/`, `/rooms/${id}/other`, `/rooms/${id}/files/`, `/rooms/${id}/files/abc`, `/rooms/${id}/files/1234567890123456`, `/rooms/${id}/files/-1`]) {
      const res = await SELF.fetch(`${BASE}${path}`, { headers: { Origin: ORIGIN } });
      expect(res.status, path).toBe(404);
      expect(await res.text()).toBe("not found");
    }
  });
});

describe("making a room (POST /rooms)", () => {
  it("answers a preflight from an allowed page", async () => {
    const res = await SELF.fetch(`${BASE}/rooms`, { method: "OPTIONS", headers: { Origin: ORIGIN, "Access-Control-Request-Method": "POST" } });
    expect(res.status).toBe(204);
    expect(Object.fromEntries(res.headers)).toMatchObject({
      "access-control-allow-origin": ORIGIN,
      "access-control-allow-methods": "POST",
      "access-control-allow-headers": "Content-Type",
      "access-control-max-age": "86400",
      vary: "Origin",
    });
    expect(await res.text()).toBe("");
  });

  it("turns away other pages, and requests with no Origin, without CORS headers", async () => {
    for (const origin of ["https://evil.example", null]) {
      for (const method of ["OPTIONS", "POST"]) {
        const res = await SELF.fetch(`${BASE}/rooms`, { method, headers: origin ? { Origin: origin } : {}, body: method === "POST" ? JSON.stringify({ id: newId() }) : null });
        expect(res.status).toBe(403);
        expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
        expect(await errorOf(res)).toBe("origin not allowed");
      }
    }
  });

  it("takes only POST", async () => {
    for (const method of ["GET", "PUT", "DELETE", "PATCH"]) {
      const res = await SELF.fetch(`${BASE}/rooms`, { method, headers: { Origin: ORIGIN } });
      expect(res.status, method).toBe(405);
      expect(res.headers.get("Allow")).toBe("POST");
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
    }
  });

  it("answers 201 with CORS headers, and makes the room", async () => {
    const id = newId();
    const res = await post(JSON.stringify({ id }));
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ ok: true });
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
    expect(res.headers.get("Vary")).toBe("Origin");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await exists(id)).toBe(true);
  });

  it("answers 400 for a body that doesn't name a room id", async () => {
    const bodies: (string | null)[] = [
      null,
      "",
      "not json",
      "{",
      "null", // .id of null throws: still a 400, not a crash
      "[]",
      "42",
      "{}",
      JSON.stringify({ id: 42 }),
      JSON.stringify({ id: newId().toUpperCase() }),
      JSON.stringify({ id: [newId()] }),
      JSON.stringify({ code: newId() }),
    ];
    for (const body of bodies) {
      const res = await post(body);
      expect(res.status, String(body)).toBe(400);
      expect(await errorOf(res)).toBe("bad room id");
    }
  });

  it("won't read a body over 256 bytes, whether or not it says how long it is", async () => {
    const id = newId();
    const long = JSON.stringify({ id, pad: "x".repeat(300) });
    expect((await post(long)).status).toBe(400); // with a Content-Length
    expect((await post(streamOf(long.slice(0, 150), long.slice(150)))).status).toBe(400); // streamed: stopped once past 256
    expect(await exists(id)).toBe(false);
    // A streamed body in several pieces, under the limit, is put together.
    const json = JSON.stringify({ id });
    expect((await post(streamOf(json.slice(0, 5), json.slice(5, 20), json.slice(20)))).status).toBe(201);
    expect(await exists(id)).toBe(true);
    // Exactly 256 bytes is fine.
    const other = newId();
    const exact = JSON.stringify({ id: other, pad: "" });
    const padded = exact.replace('"pad":""', `"pad":"${"x".repeat(256 - exact.length)}"`);
    expect(padded.length).toBe(256);
    expect((await post(padded)).status).toBe(201);
  });

  it("stops reading a streamed body once it's past 256 bytes, and lets the rest go", async () => {
    let pulls = 0;
    let cancelled = false;
    // A body that would go on for ever, 100 bytes at a time.
    const endless = new ReadableStream<Uint8Array>({
      pull(c) {
        pulls++;
        c.enqueue(new Uint8Array(100).fill(0x20));
      },
      cancel() {
        cancelled = true;
      },
    });
    const res = await call(new Request(`${BASE}/rooms`, { method: "POST", headers: { Origin: ORIGIN }, body: endless }));
    expect(res.status).toBe(400);
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(10);
  });

  it("answers 409 for an id that's taken, leaving the room as it was", async () => {
    const id = await createRoom();
    const a = await connect(id);
    await a.synced();
    a.clip(pattern(100));
    await a.next("clip");
    const res = await post(JSON.stringify({ id }));
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toBe("taken");
    expect(await (await connect(id)).synced()).toHaveLength(1);
  });

  it("lets an address make 10 rooms a minute", async () => {
    const ip = "203.0.113.11";
    for (let i = 0; i < 10; i++) expect((await post(JSON.stringify({ id: newId() }), { "CF-Connecting-IP": ip })).status).toBe(201);
    const id = newId();
    const res = await post(JSON.stringify({ id }), { "CF-Connecting-IP": ip });
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("60");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
    expect(await errorOf(res)).toMatch(/Too many rooms made/);
    expect(await exists(id)).toBe(false);
    // Another address isn't held to it.
    expect((await post(JSON.stringify({ id }), { "CF-Connecting-IP": "203.0.113.12" })).status).toBe(201);
  });

  it("counts a refused request against the limit before reading its body", async () => {
    const res = await withLimits(new Request(`${BASE}/rooms`, { method: "POST", headers: ipHeaders("203.0.113.13"), body: "garbage" }), { CREATE_LIMIT: refuseAll });
    expect(res.status).toBe(429); // not 400: the body wasn't looked at
  });

  it("lets a request through when the rate limiter itself fails", async () => {
    const id = newId();
    const res = await withLimits(new Request(`${BASE}/rooms`, { method: "POST", headers: ipHeaders("203.0.113.14"), body: JSON.stringify({ id }) }), { CREATE_LIMIT: broken });
    expect(res.status).toBe(201);
    expect(await exists(id)).toBe(true);
  });

  it("doesn't rate-limit a request with no address (tests, local development)", async () => {
    const res = await withLimits(new Request(`${BASE}/rooms`, { method: "POST", headers: { Origin: ORIGIN }, body: JSON.stringify({ id: newId() }) }), { CREATE_LIMIT: refuseAll });
    expect(res.status).toBe(201);
  });
});

describe("looking up a room (GET /rooms/:id)", () => {
  it("says how many devices have it open", async () => {
    const id = await createRoom();
    let res = await lookup(id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ code: id, devices: 0, full: false });
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
    const a = await connect(id);
    await a.synced();
    res = await lookup(id);
    expect(await res.json()).toEqual({ code: id, devices: 1, full: false });
  });

  it("answers 404 for an id that can't be a room, or isn't one", async () => {
    for (const id of ["KQF39E", newId().toUpperCase(), "%20", newId()]) {
      const res = await lookup(id);
      expect(res.status, id).toBe(404);
      expect(await errorOf(res)).toBe("no such room");
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
    }
  });

  it("takes only GET, from an allowed page", async () => {
    const id = await createRoom();
    for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) {
      const res = await lookup(id, { method });
      expect(res.status, method).toBe(405);
      expect(res.headers.get("Allow")).toBe("GET");
    }
    for (const origin of ["https://evil.example", null]) {
      const res = await lookup(id, {}, origin);
      expect(res.status).toBe(403);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    }
  });

  it("lets an address look up or connect 30 times a minute, together", async () => {
    const ip = "203.0.113.21";
    const id = await createRoom();
    for (let i = 0; i < 29; i++) expect((await lookup(id, { headers: { "CF-Connecting-IP": ip } })).status).toBe(200);
    expect((await upgrade(id, { "CF-Connecting-IP": ip })).status).toBe(101); // the 30th
    const res = await lookup(id, { headers: { "CF-Connecting-IP": ip } });
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("60");
    expect(await errorOf(res)).toMatch(/Too many tries/);
    const ws = await upgrade(id, { "CF-Connecting-IP": ip });
    expect(ws.status).toBe(429);
    expect(await ws.text()).toMatch(/too many tries/);
    expect((await lookup(id, { headers: { "CF-Connecting-IP": "203.0.113.22" } })).status).toBe(200);
  });

  it("lets a lookup through when the rate limiter fails, and refuses it when it says no", async () => {
    const id = await createRoom();
    const req = () => new Request(`${BASE}/rooms/${id}`, { headers: ipHeaders("203.0.113.23") });
    expect((await withLimits(req(), { OPEN_LIMIT: broken })).status).toBe(200);
    expect((await withLimits(req(), { OPEN_LIMIT: refuseAll })).status).toBe(429);
  });
});

describe("a room's WebSocket (GET /rooms/:id/ws)", () => {
  it("is only for allowed pages", async () => {
    const id = await createRoom();
    for (const origin of ["https://evil.example", "null"]) {
      const res = await upgrade(id, { Origin: origin });
      expect(res.status).toBe(403);
      expect(await res.text()).toBe("origin not allowed");
    }
    const res = await SELF.fetch(`${BASE}/rooms/${id}/ws`, { headers: { Upgrade: "websocket" } });
    expect(res.status).toBe(403);
  });

  it("needs a GET that asks to upgrade to a WebSocket", async () => {
    const id = await createRoom();
    for (const headers of [{ Upgrade: "h2c" }, { Upgrade: "" }]) {
      const res = await upgrade(id, headers);
      expect(res.status).toBe(426);
      expect(res.headers.get("Upgrade")).toBe("websocket");
    }
    // (A POST asking to upgrade is called directly: through a binding the
    // runtime sends every WebSocket handshake as a GET.)
    const posted = await call(new Request(`${BASE}/rooms/${id}/ws`, { method: "POST", headers: { Origin: ORIGIN, Upgrade: "websocket" } }));
    expect(posted.status).toBe(426);
    // The header's case doesn't matter.
    const res = await upgrade(id, { Upgrade: "WebSocket" });
    expect(res.status).toBe(101);
    res.webSocket!.accept();
    res.webSocket!.close(1000);
  });

  it("answers 404 for an id that can't be a room, or isn't one", async () => {
    for (const id of ["KQF39E", newId().toUpperCase(), newId()]) {
      const res = await upgrade(id);
      expect(res.status, id).toBe(404);
      expect(await res.text()).toBe("no such room");
    }
  });

  it("lets a connection through when the rate limiter fails, and refuses it when it says no", async () => {
    const id = await createRoom();
    const req = () => new Request(`${BASE}/rooms/${id}/ws`, { headers: { ...ipHeaders("203.0.113.31"), Upgrade: "websocket" } });
    const ok = await withLimits(req(), { OPEN_LIMIT: broken });
    expect(ok.status).toBe(101);
    ok.webSocket!.accept();
    ok.webSocket!.close(1000);
    expect((await withLimits(req(), { OPEN_LIMIT: refuseAll })).status).toBe(429);
  });
});

describe("downloading a file (GET /rooms/:id/files/:clip)", () => {
  async function roomWithFile(bytes = pattern(3000)) {
    const id = await createRoom();
    const a = await connect(id);
    await a.synced();
    a.clip(bytes, { inline: false });
    const clip = (await a.next("clip")).clip!;
    a.ws.close(1000);
    return { id, clip };
  }

  it("serves the encrypted bytes as a download that can't be run", async () => {
    const { id, clip } = await roomWithFile();
    const res = await fileOf(id, clip.id);
    expect(res.status).toBe(200);
    expect(Object.fromEntries(res.headers)).toMatchObject({
      "content-type": "application/octet-stream",
      "content-length": "3000",
      "content-disposition": `attachment; filename="clip-${clip.id}.bin"`,
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "cache-control": "no-store",
      "access-control-allow-origin": ORIGIN,
      vary: "Origin",
      "access-control-expose-headers": "Content-Length, Content-Disposition",
    });
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(pattern(3000));
  });

  it("is only for allowed pages, and only GET", async () => {
    const { id, clip } = await roomWithFile();
    for (const origin of ["https://evil.example", null]) {
      const res = await fileOf(id, clip.id, {}, origin);
      expect(res.status).toBe(403);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    }
    for (const method of ["POST", "DELETE", "PUT", "OPTIONS"]) {
      const res = await fileOf(id, clip.id, { method });
      expect(res.status, method).toBe(405);
      expect(res.headers.get("Allow")).toBe("GET");
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
    }
  });

  it("answers 404, with CORS headers, for a room or file that isn't there", async () => {
    const { id, clip } = await roomWithFile();
    const cases: [string, string | number, string][] = [
      ["KQF39E", clip.id, "no such room"],
      [newId(), clip.id, "no such room"], // a well-formed id, but no room
      [id, clip.id + 1, "no such file"],
      [id, 0, "no such file"],
      [id, String(clip.id + 1).padStart(15, "0"), "no such file"], // 15 digits, the most a clip id may have
    ];
    for (const [room, file, why] of cases) {
      const res = await fileOf(room, file);
      expect(res.status, `${room}/${file}`).toBe(404);
      expect(await res.text()).toContain(why);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
    }
  });

  it("lets an address download 120 files a minute, apart from its lookups", async () => {
    const ip = "203.0.113.41";
    const { id, clip } = await roomWithFile();
    const get = () => fileOf(id, clip.id, { headers: { "CF-Connecting-IP": ip } });
    for (let i = 0; i < 120; i++) {
      const res = await get();
      expect(res.status).toBe(200);
      await res.arrayBuffer();
    }
    const res = await get();
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("60");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
    expect(await errorOf(res)).toMatch(/Too many downloads/);
    // Its lookups aren't used up by downloading.
    expect((await lookup(id, { headers: { "CF-Connecting-IP": ip } })).status).toBe(200);
  });

  it("lets a download through when the rate limiter fails, and refuses it when it says no", async () => {
    const { id, clip } = await roomWithFile();
    const req = () => new Request(`${BASE}/rooms/${id}/files/${clip.id}`, { headers: ipHeaders("203.0.113.42") });
    const ok = await withLimits(req(), { DOWNLOAD_LIMIT: broken });
    expect(ok.status).toBe(200);
    expect(new Uint8Array(await ok.arrayBuffer())).toEqual(pattern(3000));
    expect((await withLimits(req(), { DOWNLOAD_LIMIT: refuseAll })).status).toBe(429);
  });
});
