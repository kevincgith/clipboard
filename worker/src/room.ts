// One room: a Durable Object keyed by its code. It keeps the room's clips in
// its own SQLite storage and talks to every device that has the room open
// over WebSockets accepted with the Hibernation API, so a quiet room costs
// nothing while it waits, sockets and all.
//
// Everything a device sends goes through here one message at a time, and is
// sent straight on to every device in the room, the sender included (that
// echo is how the sender knows it arrived). A file's bytes aren't sent on:
// devices are told about it, and download it from here when someone asks.

import { DurableObject } from "cloudflare:workers";
import { CHUNK_BYTES, DEFAULT_NAME, MAX_FILE_BYTES, parseFileFrame, parseOp, Refusal, utf8Bytes, type Clip, type FileOp, type ImageType, type Op } from "./model";
import type { Env } from "./index";

// Open connections per room.
export const MAX_CONNECTIONS = 20;
// What a room keeps: its newest clips, up to this many and this many bytes.
export const MAX_CLIPS = 30;
export const MAX_ROOM_BYTES = 500 * 1024 * 1024;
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

// v: the storage layout (2: files).
interface Meta {
  code: string;
  created: number;
  used: number;
  v?: number;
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
  kind: "text" | "image" | "file";
  body: string;
  mime: string | null;
  w: number | null;
  h: number | null;
  name: string | null;
  by: string;
  src: string;
  at: number;
  size: number;
  nonce: string | null;
};

// A text clip's text or an image's base64 is in `body`; a file's bytes are
// in `chunks`, CHUNK_BYTES a row.
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS clips (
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
    nonce TEXT UNIQUE,
    name TEXT
  )`,
  "CREATE TABLE IF NOT EXISTS chunks (clip INTEGER NOT NULL, seq INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (clip, seq))",
];
const LAYOUT = 2;

function toClip(r: Row): Clip {
  const base = { id: r.id, by: r.by, from: r.src, at: r.at, ...(r.nonce && { nonce: r.nonce }) };
  switch (r.kind) {
    case "text":
      return { ...base, kind: "text", text: r.body };
    case "image":
      return { ...base, kind: "image", mime: r.mime as ImageType, data: r.body, w: r.w!, h: r.h! };
    case "file":
      return { ...base, kind: "file", name: r.name ?? "file", mime: r.mime ?? "application/octet-stream", size: r.size };
  }
}

// A Content-Disposition that keeps the file's own name, with an ASCII one
// for old clients.
function attachment(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

// The room's meta (null: no such room), its storage first brought up to the
// current layout if it was made before files.
export async function upgrade(storage: DurableObjectStorage): Promise<Meta | null> {
  const meta = (await storage.get<Meta>("meta")) ?? null;
  if (!meta || (meta.v ?? 1) >= LAYOUT) return meta;
  try {
    storage.sql.exec("ALTER TABLE clips ADD COLUMN name TEXT");
  } catch {
    // already there
  }
  for (const s of SCHEMA) storage.sql.exec(s);
  meta.v = LAYOUT;
  await storage.put("meta", meta);
  return meta;
}

export class Room extends DurableObject<Env> {
  private meta: Meta | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
    // Only a read, for a code that isn't a room: looking one up must not
    // leave storage behind. The tables are made when the room is (or, for a
    // room made before files, the first time it wakes now).
    void ctx.blockConcurrencyWhile(async () => {
      this.meta = await upgrade(ctx.storage);
    });
  }

  private get sql() {
    return this.ctx.storage.sql;
  }

  private get budget() {
    return this.env.BUDGET.getByName("all");
  }

  // ---- Called by the Worker -------------------------------------------------

  // A fresh random code: true if the room is new (and now exists), false if
  // the code is taken.
  async create(code: string): Promise<boolean> {
    if (this.meta) return false;
    const now = Date.now();
    for (const s of SCHEMA) this.sql.exec(s);
    this.meta = { code, created: now, used: now, v: LAYOUT };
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

  // The room's WebSocket (…/ws), or one of its files (…/files/<id>).
  async fetch(request: Request): Promise<Response> {
    if (!this.meta) return new Response("no such room", { status: 404 });
    const file = new URL(request.url).pathname.match(/\/files\/(\d+)$/);
    return file ? this.download(Number(file[1])) : this.accept();
  }

  private async accept(): Promise<Response> {
    const meta = this.meta!;
    if (this.ctx.getWebSockets().length >= MAX_CONNECTIONS) return new Response("this room is full", { status: 503 });
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    const conn: Conn = { id: crypto.randomUUID().slice(0, 8), name: DEFAULT_NAME, tokens: RATE_BURST, at: Date.now(), strikes: 0 };
    server.serializeAttachment(conn);
    // The room, then each clip oldest first (one message each, so no message
    // gets too big), then "synced": the page now has all of it.
    this.send(server, { t: "room", code: meta.code, you: conn.id, peers: this.peers(), ttl: CLIP_TTL_MS, maxFile: MAX_FILE_BYTES });
    for (const r of this.sql.exec<Row>("SELECT * FROM clips ORDER BY id")) this.send(server, { t: "clip", clip: toClip(r) });
    this.send(server, { t: "synced" });
    this.broadcastPeers();
    meta.used = Date.now();
    await this.ctx.storage.put("meta", meta);
    await this.ctx.storage.setAlarm(this.nextCheck());
    return new Response(null, { status: 101, webSocket: client });
  }

  // A file, read out of its rows one at a time as the download goes.
  private download(id: number): Response {
    const row = this.sql.exec<Row>("SELECT * FROM clips WHERE id = ? AND kind = 'file'", id).toArray()[0];
    if (!row) return new Response("no such file", { status: 404 });
    let seq = 0;
    const body = new ReadableStream<Uint8Array>({
      pull: (ctl) => {
        const chunk = this.sql.exec<{ data: ArrayBuffer }>("SELECT data FROM chunks WHERE clip = ? AND seq = ?", id, seq++).toArray()[0];
        if (chunk) ctl.enqueue(new Uint8Array(chunk.data));
        else ctl.close();
      },
    });
    return new Response(body, {
      headers: {
        // Never served as what it says it is: a page on this domain could
        // otherwise run whatever someone uploaded.
        "Content-Type": "application/octet-stream",
        "Content-Length": String(row.size),
        "Content-Disposition": attachment(row.name ?? "file"),
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Cache-Control": "no-store",
      },
    });
  }

  // ---- Messages ----------------------------------------------------------------

  async webSocketMessage(ws: WebSocket, frame: string | ArrayBuffer) {
    if (!this.meta) return ws.close(1011, "no such room");
    if (frame === PING) return ws.send(PONG);
    if (!this.admit(ws, frame)) return;
    let op: Op | FileOp | null;
    try {
      op = typeof frame === "string" ? parseOp(frame) : parseFileFrame(frame);
    } catch (e) {
      if (!(e instanceof Refusal)) throw e;
      return this.send(ws, { t: "error", message: e.message, nonce: e.nonce ?? nonceIn(frame) });
    }
    if (!op) return this.send(ws, { t: "error", message: "That message wasn't understood. Reload the page." });
    const conn = ws.deserializeAttachment() as Conn;
    switch (op.t) {
      case "text":
      case "image":
      case "file":
        return this.add(ws, conn, op);
      case "delete": {
        const gone = this.remove("id = ?", op.id);
        if (gone.length) this.broadcast({ t: "deleted", ids: gone });
        return this.report();
      }
      case "clear":
        this.remove("1");
        this.broadcast({ t: "cleared" });
        await this.report();
        return this.touch();
      case "name":
        conn.name = op.name;
        ws.serializeAttachment(conn);
        return this.broadcastPeers();
    }
  }

  private async add(ws: WebSocket, conn: Conn, op: Extract<Op, { t: "text" | "image" }> | FileOp) {
    // Sent again after a dropped connection: it's already here.
    if (op.nonce) {
      const had = this.sql.exec<Row>("SELECT * FROM clips WHERE nonce = ?", op.nonce).toArray()[0];
      if (had) return this.send(ws, { t: "clip", clip: toClip(had) });
    }
    const body = op.t === "text" ? op.text : op.t === "image" ? op.data : "";
    const size = op.t === "file" ? op.bytes.byteLength : utf8Bytes(body);
    // A file needs room in Clipboard as a whole first (counted before this
    // room makes space by letting old clips go, so it errs on the safe side).
    if (op.t === "file" && !(await this.budget.reserve(this.meta!.code, this.totalBytes() + size)))
      return this.send(ws, { t: "error", message: "Clipboard is out of space right now. Try a smaller file, or try again later.", nonce: op.nonce });
    const row = this.sql
      .exec<Row>(
        "INSERT INTO clips (kind, body, mime, w, h, name, by, src, at, size, nonce) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *",
        op.t,
        body,
        op.t === "text" ? null : op.mime,
        op.t === "image" ? op.w : null,
        op.t === "image" ? op.h : null,
        op.t === "file" ? op.name : null,
        conn.name,
        conn.id,
        Date.now(),
        size,
        op.nonce ?? null,
      )
      .one();
    if (op.t === "file")
      for (let seq = 0, at = 0; at < size; seq++, at += CHUNK_BYTES)
        this.sql.exec("INSERT INTO chunks (clip, seq, data) VALUES (?, ?, ?)", row.id, seq, op.bytes.slice(at, at + CHUNK_BYTES).buffer);
    // Keep the newest MAX_CLIPS, within MAX_ROOM_BYTES (the clip just added
    // always stays).
    const dropped: number[] = [];
    for (;;) {
      const { n, bytes } = this.sql.exec<{ n: number; bytes: number }>("SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM clips").one();
      if (n <= 1 || (n <= MAX_CLIPS && bytes <= MAX_ROOM_BYTES)) break;
      dropped.push(...this.remove("id = (SELECT MIN(id) FROM clips)"));
    }
    if (dropped.length) this.broadcast({ t: "deleted", ids: dropped });
    this.broadcast({ t: "clip", clip: toClip(row) });
    await this.report();
    await this.touch();
  }

  // Delete the clips matching `where`, with their files' rows; their ids.
  private remove(where: string, ...params: (string | number)[]): number[] {
    const ids = this.sql.exec<{ id: number }>(`DELETE FROM clips WHERE ${where} RETURNING id`, ...params).toArray().map((r) => r.id);
    if (ids.length) this.sql.exec("DELETE FROM chunks WHERE clip NOT IN (SELECT id FROM clips)");
    return ids;
  }

  private totalBytes(): number {
    return this.sql.exec<{ n: number }>("SELECT COALESCE(SUM(size), 0) AS n FROM clips").one().n;
  }

  // Tell the budget what this room holds now.
  private async report() {
    try {
      await this.budget.record(this.meta!.code, this.totalBytes());
    } catch {
      // the next report puts it right
    }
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
    const gone = this.remove("at <= ?", now - CLIP_TTL_MS);
    if (gone.length) {
      this.broadcast({ t: "deleted", ids: gone });
      await this.report();
    }
    const next = this.nextCheck();
    if (now < next) return this.ctx.storage.setAlarm(next);
    if (this.ctx.getWebSockets().length) return this.ctx.storage.setAlarm(now + RECHECK_MS);
    await this.report(); // empty: takes it off the budget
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
// (ahead of the text, which could hold anything; in a file message, in the
// JSON before the file).
function nonceIn(frame: string | ArrayBuffer): string | undefined {
  const head = typeof frame === "string" ? frame.slice(0, 200) : new TextDecoder().decode(new Uint8Array(frame, 0, Math.min(frame.byteLength, 300)));
  return head.match(/"nonce":"([A-Za-z0-9_-]{8,40})"/)?.[1];
}
