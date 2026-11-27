// One room: a Durable Object keyed by its code. It keeps the room's clips in
// its own SQLite storage and talks to every device that has the room open
// over WebSockets accepted with the Hibernation API, so a quiet room costs
// nothing while it waits, sockets and all.
//
// Everything a device sends goes through here one message at a time, and is
// sent straight on to every device in the room, the sender included (that
// echo is how the sender knows it arrived).

import { DurableObject } from "cloudflare:workers";
import { DEFAULT_NAME, parseOp, Refusal, utf8Bytes, type Clip, type ImageType, type Op } from "./model";
import type { Env } from "./index";

// Open connections per room.
export const MAX_CONNECTIONS = 20;
// What a room keeps: its newest clips, up to this many and this many bytes.
export const MAX_CLIPS = 30;
export const MAX_ROOM_BYTES = 12 * 1024 * 1024;
// A clip is deleted this long after it was posted. A room with no clips left
// is removed this long after it was last opened or posted to (never while a
// device has it open: it's looked at again later).
export const CLIP_TTL_MS = 24 * 3600_000;
export const ROOM_TTL_MS = 30 * 24 * 3600_000;
const RECHECK_MS = 3600_000;
// Per connection: bursts of this many messages, then this many a second; a
// connection over the limit this many times in a row is closed.
const RATE_BURST = 20;
const RATE_PER_SECOND = 3;
const RATE_STRIKES = 15;

// The heartbeat: pages send exactly this every 25s and are answered without
// waking the room.
const PING = JSON.stringify({ t: "ping" });
const PONG = JSON.stringify({ t: "pong" });

interface Meta {
  code: string;
  created: number;
  used: number;
}

// What each socket carries through hibernation.
interface Conn {
  id: string;
  name: string;
  tokens: number;
  at: number;
  strikes: number;
}

type Row = {
  id: number;
  kind: "text" | "image";
  body: string;
  mime: string | null;
  w: number | null;
  h: number | null;
  by: string;
  src: string;
  at: number;
  nonce: string | null;
};

const SCHEMA = `CREATE TABLE IF NOT EXISTS clips (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  mime TEXT,
  w INTEGER,
  h INTEGER,
  by TEXT NOT NULL,
  src TEXT NOT NULL,
  at INTEGER NOT NULL,
  size INTEGER NOT NULL,
  nonce TEXT UNIQUE
)`;

function toClip(r: Row): Clip {
  const base = { id: r.id, by: r.by, from: r.src, at: r.at, ...(r.nonce && { nonce: r.nonce }) };
  return r.kind === "text"
    ? { ...base, kind: "text", text: r.body }
    : { ...base, kind: "image", mime: r.mime as ImageType, data: r.body, w: r.w!, h: r.h! };
}

export class Room extends DurableObject<Env> {
  private meta: Meta | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
    // Only a read: looking up a code that isn't a room must not leave
    // storage behind. The table is made when the room is.
    void ctx.blockConcurrencyWhile(async () => {
      this.meta = (await ctx.storage.get<Meta>("meta")) ?? null;
    });
  }

  private get sql() {
    return this.ctx.storage.sql;
  }

  // ---- Called by the Worker -------------------------------------------------

  // A fresh random code: true if the room is new (and now exists), false if
  // the code is taken.
  async create(code: string): Promise<boolean> {
    if (this.meta) return false;
    const now = Date.now();
    this.sql.exec(SCHEMA);
    this.meta = { code, created: now, used: now };
    await this.ctx.storage.put("meta", this.meta);
    await this.ctx.storage.setAlarm(this.nextCheck());
    return true;
  }

  // Whether there's such a room, and if so how many devices have it open and
  // whether more fit (so a page that was turned away can say why).
  async info(): Promise<{ code: string; devices: number; full: boolean } | null> {
    if (!this.meta) return null;
    const devices = this.ctx.getWebSockets().length;
    return { code: this.meta.code, devices, full: devices >= MAX_CONNECTIONS };
  }

  async fetch(_request: Request): Promise<Response> {
    if (!this.meta) return new Response("no such room", { status: 404 });
    if (this.ctx.getWebSockets().length >= MAX_CONNECTIONS) return new Response("this room is full", { status: 503 });
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    const conn: Conn = { id: crypto.randomUUID().slice(0, 8), name: DEFAULT_NAME, tokens: RATE_BURST, at: Date.now(), strikes: 0 };
    server.serializeAttachment(conn);
    // The room, then each clip oldest first (one message each, so no message
    // gets too big), then "synced": the page now has all of it.
    this.send(server, { t: "room", code: this.meta.code, you: conn.id, peers: this.peers(), ttl: CLIP_TTL_MS });
    for (const r of this.sql.exec<Row>("SELECT * FROM clips ORDER BY id")) this.send(server, { t: "clip", clip: toClip(r) });
    this.send(server, { t: "synced" });
    this.broadcastPeers();
    this.meta.used = Date.now();
    await this.ctx.storage.put("meta", this.meta);
    await this.ctx.storage.setAlarm(this.nextCheck());
    return new Response(null, { status: 101, webSocket: client });
  }

  // ---- Messages ----------------------------------------------------------------

  async webSocketMessage(ws: WebSocket, frame: string | ArrayBuffer) {
    if (!this.meta) return ws.close(1011, "no such room");
    if (frame === PING) return ws.send(PONG);
    if (!this.admit(ws, frame)) return;
    let op: Op | null;
    try {
      op = typeof frame === "string" ? parseOp(frame) : null;
    } catch (e) {
      if (!(e instanceof Refusal)) throw e;
      return this.send(ws, { t: "error", message: e.message, nonce: nonceIn(frame) });
    }
    if (!op) return this.send(ws, { t: "error", message: "That message wasn't understood. Reload the page." });
    const conn = ws.deserializeAttachment() as Conn;
    switch (op.t) {
      case "text":
      case "image":
        return this.add(ws, conn, op);
      case "delete": {
        const gone = this.sql.exec<{ id: number }>("DELETE FROM clips WHERE id = ? RETURNING id", op.id).toArray();
        if (gone.length) this.broadcast({ t: "deleted", ids: [op.id] });
        return;
      }
      case "clear":
        this.sql.exec("DELETE FROM clips");
        this.broadcast({ t: "cleared" });
        return this.touch();
      case "name":
        conn.name = op.name;
        ws.serializeAttachment(conn);
        return this.broadcastPeers();
    }
  }

  private async add(ws: WebSocket, conn: Conn, op: Extract<Op, { t: "text" | "image" }>) {
    // Sent again after a dropped connection: it's already here.
    if (op.nonce) {
      const had = this.sql.exec<Row>("SELECT * FROM clips WHERE nonce = ?", op.nonce).toArray()[0];
      if (had) return this.send(ws, { t: "clip", clip: toClip(had) });
    }
    const now = Date.now();
    const body = op.t === "text" ? op.text : op.data;
    const row = this.sql
      .exec<Row>(
        "INSERT INTO clips (kind, body, mime, w, h, by, src, at, size, nonce) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *",
        op.t,
        body,
        op.t === "image" ? op.mime : null,
        op.t === "image" ? op.w : null,
        op.t === "image" ? op.h : null,
        conn.name,
        conn.id,
        now,
        utf8Bytes(body),
        op.nonce ?? null,
      )
      .one();
    // Keep the newest MAX_CLIPS, within MAX_ROOM_BYTES (the clip just added
    // always stays).
    const dropped: number[] = [];
    for (;;) {
      const { n, bytes } = this.sql.exec<{ n: number; bytes: number }>("SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM clips").one();
      if (n <= 1 || (n <= MAX_CLIPS && bytes <= MAX_ROOM_BYTES)) break;
      dropped.push(this.sql.exec<{ id: number }>("DELETE FROM clips WHERE id = (SELECT MIN(id) FROM clips) RETURNING id").one().id);
    }
    if (dropped.length) this.broadcast({ t: "deleted", ids: dropped });
    this.broadcast({ t: "clip", clip: toClip(row) });
    await this.touch();
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string) {
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
    } catch {
      // already closed
    }
    this.broadcastPeers(ws);
  }

  async webSocketError(ws: WebSocket) {
    try {
      ws.close(1011, "error");
    } catch {
      // already closed
    }
    this.broadcastPeers(ws);
  }

  // ---- Clean-up ------------------------------------------------------------------

  // When to look again: when the oldest clip is due to go, or, with none,
  // when the room is.
  private nextCheck(): number {
    const { at } = this.sql.exec<{ at: number | null }>("SELECT MIN(at) AS at FROM clips").one();
    return at !== null ? at + CLIP_TTL_MS : this.meta!.used + ROOM_TTL_MS;
  }

  private async touch() {
    this.meta!.used = Date.now();
    await this.ctx.storage.put("meta", this.meta);
    await this.ctx.storage.setAlarm(this.nextCheck());
  }

  async alarm() {
    if (!this.meta) return;
    const now = Date.now();
    const gone = this.sql.exec<{ id: number }>("DELETE FROM clips WHERE at <= ? RETURNING id", now - CLIP_TTL_MS).toArray();
    if (gone.length) this.broadcast({ t: "deleted", ids: gone.map((r) => r.id) });
    const next = this.nextCheck();
    if (now < next) return this.ctx.storage.setAlarm(next);
    if (this.ctx.getWebSockets().length) return this.ctx.storage.setAlarm(now + RECHECK_MS);
    this.meta = null;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  // ---- Helpers --------------------------------------------------------------------

  // Who has the room open, leaving out a socket that's closing.
  private peers(except?: WebSocket) {
    return this.ctx
      .getWebSockets()
      .filter((s) => s !== except && s.readyState === WebSocket.OPEN)
      .map((s) => {
        const c = s.deserializeAttachment() as Conn;
        return { id: c.id, name: c.name };
      });
  }

  private broadcastPeers(except?: WebSocket) {
    this.broadcast({ t: "peers", peers: this.peers(except) }, except);
  }

  private broadcast(msg: object, except?: WebSocket) {
    const text = JSON.stringify(msg);
    for (const s of this.ctx.getWebSockets()) {
      if (s === except) continue;
      try {
        s.send(text);
      } catch {
        // closing - nothing to do
      }
    }
  }

  private send(ws: WebSocket, msg: object) {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // closing - its close handler tidies up
    }
  }

  // Token bucket: true if this message may go through.
  private admit(ws: WebSocket, frame: string | ArrayBuffer): boolean {
    const c = ws.deserializeAttachment() as Conn;
    const now = Date.now();
    c.tokens = Math.min(RATE_BURST, c.tokens + ((now - c.at) / 1000) * RATE_PER_SECOND);
    c.at = now;
    const ok = c.tokens >= 1;
    if (ok) {
      c.tokens -= 1;
      c.strikes = 0;
    } else c.strikes++;
    ws.serializeAttachment(c);
    if (ok) return true;
    if (c.strikes >= RATE_STRIKES) ws.close(1008, "too many messages");
    else this.send(ws, { t: "error", message: "Slow down a little.", nonce: nonceIn(frame) });
    return false;
  }
}

// The nonce of a message that was refused, so the page can drop it from what
// it's waiting on. Only looked for near the start, where the page puts it
// (ahead of the text, which could hold anything).
function nonceIn(frame: string | ArrayBuffer): string | undefined {
  if (typeof frame !== "string") return undefined;
  return frame.slice(0, 200).match(/"nonce":"([A-Za-z0-9_-]{8,40})"/)?.[1];
}
