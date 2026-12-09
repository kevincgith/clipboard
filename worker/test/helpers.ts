// What the tests share: making rooms, connecting to them as a page would,
// and reaching into a room's Durable Object.

import { env, runInDurableObject, SELF } from "cloudflare:test";
import { expect } from "vitest";
import type { Env } from "../src/index";
import { joinFrame, splitFrame, type Clip } from "../src/model";
import type { Room } from "../src/room";

export const ORIGIN = "http://localhost:8791";
export const BASE = "https://room.test";
// What the page would send: base64 of encrypted bytes. The server never
// decrypts, so stand-ins do.
export const META = "bWV0YQ==";
export const NAME_MAC = "TWFjIChlbmNyeXB0ZWQp";
export const NAME_PHONE = "aVBob25lIChlbmNyeXB0ZWQp";

export type Msg = {
  t: string;
  clip?: Clip;
  body?: Uint8Array;
  ids?: number[];
  full?: boolean;
  message?: string;
  nonce?: string;
  you?: string;
  for?: string;
  id?: number;
  bytes?: number;
  peers?: { id: string; name: string }[];
};

export const newId = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");

export async function createRoom(id = newId(), origin = ORIGIN) {
  const res = await SELF.fetch(`${BASE}/rooms`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify({ id }) });
  expect(res.status).toBe(201);
  return id;
}

export class Client {
  inbox: Msg[] = [];
  closed: number | null = null;
  reason: string | null = null;
  // This connection's id, as the room told it on connecting.
  you: string | null = null;
  private wake: (() => void) | null = null;
  constructor(readonly ws: WebSocket) {
    // Binary messages arrive as Blobs: read in order, so a clip can't
    // overtake the messages after it.
    let order = Promise.resolve();
    ws.addEventListener("message", (e) => {
      const data = e.data as string | Blob;
      order = order.then(async () => {
        if (typeof data === "string") {
          const m = JSON.parse(data) as Msg;
          if (m.t === "room") this.you = m.you!;
          this.inbox.push(m);
        } else {
          const parts = splitFrame(await data.arrayBuffer())!;
          this.inbox.push({ ...(parts.head as Msg), body: parts.body });
        }
        this.wake?.();
      });
    });
    ws.addEventListener("close", (e) => {
      this.closed = e.code;
      this.reason = e.reason;
      this.wake?.();
    });
    ws.accept();
  }
  send(m: object) {
    this.ws.send(JSON.stringify(m));
  }
  clip(body: Uint8Array, opts: { nonce?: string; inline?: boolean; meta?: string } = {}) {
    this.ws.send(joinFrame({ t: "clip", nonce: opts.nonce, meta: opts.meta ?? META, inline: opts.inline ?? true }, body));
  }
  edit(id: number, meta: string, body = new Uint8Array(0)) {
    this.ws.send(joinFrame({ t: "edit", id, meta }, body));
  }
  async next(t: string, ok: (m: Msg) => boolean = () => true): Promise<Msg> {
    const deadline = Date.now() + 3000;
    for (;;) {
      const i = this.inbox.findIndex((m) => m.t === t && ok(m));
      if (i >= 0) return this.inbox.splice(i, 1)[0];
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`no ${t}: ${JSON.stringify(this.inbox.map((m) => ({ ...m, body: m.body?.byteLength }))).slice(0, 500)}`);
      await new Promise<void>((r) => {
        this.wake = r;
        setTimeout(r, left);
      });
    }
  }
  // Until the socket is closed: its close code.
  async closing(): Promise<number> {
    const deadline = Date.now() + 3000;
    while (this.closed === null) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error("not closed");
      await new Promise<void>((r) => {
        this.wake = r;
        setTimeout(r, left);
      });
    }
    return this.closed;
  }
  // Everything up to "synced": the clips the room sent on connecting.
  async synced(): Promise<Msg[]> {
    await this.next("synced");
    const clips = this.inbox.filter((m) => m.t === "clip");
    this.inbox = this.inbox.filter((m) => m.t !== "clip");
    return clips;
  }
}

export async function connect(id: string, name?: string, ip?: string) {
  const res = await SELF.fetch(`${BASE}/rooms/${id}/ws`, { headers: { Upgrade: "websocket", Origin: ORIGIN, ...(ip && { "CF-Connecting-IP": ip }) } });
  expect(res.status).toBe(101);
  const c = new Client(res.webSocket!);
  if (name) c.send({ t: "name", name });
  return c;
}

// Bytes that aren't all the same, so a row in the wrong place would show.
export const pattern = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + (i >> 12)) & 255);
export const download = (id: string, clip: number | string, origin: string | null = ORIGIN, init: RequestInit = {}) =>
  SELF.fetch(`${BASE}/rooms/${id}/files/${clip}`, { ...init, headers: origin ? { Origin: origin } : {} });
export const chunkRows = (id: string) =>
  runInDurableObject(env.ROOMS.getByName(id), (_, state) => state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM chunks").one().n);
export const budgetOf = () => env.BUDGET.getByName("all").total();
// All a room counts as taking (what it tells the budget).
export const held = (id: string) => runInDurableObject(env.ROOMS.getByName(id), (instance) => (instance as unknown as { totalBytes(): number }).totalBytes());
export const exists = async (id: string) => (await SELF.fetch(`${BASE}/rooms/${id}`, { headers: { Origin: ORIGIN } })).status === 200;

// Make everything in a room look `ms` older.
export async function age(id: string, ms: number) {
  await runInDurableObject(env.ROOMS.getByName(id), async (instance, state) => {
    state.storage.sql.exec("UPDATE clips SET at = at - ?", ms);
    const meta = (await state.storage.get<{ used: number }>("meta"))!;
    meta.used -= ms;
    await state.storage.put("meta", meta);
    (instance as unknown as { meta: unknown }).meta = meta; // the Room keeps it in memory too
  });
}

// A Room's insides, for the tests that reach in.
export type RoomInside = Pick<Room, "webSocketMessage" | "webSocketClose" | "webSocketError" | "alarm"> & {
  meta: { code: string; created: number; used: number; v?: number; title?: string } | null;
  env: Env;
  reserve(total: number, adds: number, conn: unknown): Promise<true | string>;
};

// Run `fn` inside room `id`'s Durable Object.
export const inRoom = <R>(id: string, fn: (room: RoomInside, state: DurableObjectState) => R | Promise<R>) =>
  runInDurableObject(env.ROOMS.getByName(id), (instance, state) => fn(instance as unknown as RoomInside, state));

// The room's end of a client's socket.
export function serverSocket(state: DurableObjectState, client: Client): WebSocket {
  const s = state.getWebSockets().find((w) => (w.deserializeAttachment() as { id: string }).id === client.you);
  if (!s) throw new Error(`no socket for ${client.you}`);
  return s;
}

// A Budget that can't be reached: every call fails.
export const unreachableBudget = {
  getByName: () => ({
    reserve: () => Promise.reject(new Error("budget unreachable")),
    record: () => Promise.reject(new Error("budget unreachable")),
    allowRoom: () => Promise.reject(new Error("budget unreachable")),
    total: () => Promise.reject(new Error("budget unreachable")),
  }),
} as unknown as Env["BUDGET"];

// `get()` once it gives what `ok` wants (for what a room does after it has
// sent its reply, like setting its alarm), or an error after 3s.
export async function until<T>(get: () => Promise<T>, ok: (v: T) => boolean): Promise<T> {
  const deadline = Date.now() + 3000;
  for (;;) {
    const v = await get();
    if (ok(v)) return v;
    if (Date.now() > deadline) throw new Error(`still ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
