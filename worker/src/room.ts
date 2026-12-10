// Clipboard. Copyright (C) 2026 Kevin Chan. https://github.com/kevincgith/clipboard
// Licensed under the GNU AGPL-3.0 only (see LICENSE), with an added term under its
// section 7(b): copies must keep the visible "Made by Kevin Chan" credit (see NOTICE).

// One room: a Durable Object keyed by its code. It keeps the room's clips in
// its own SQLite storage and talks to every device that has the room open
// over WebSockets accepted with the Hibernation API, so a quiet room costs
// nothing while it waits, sockets and all.
//
// Everything a device sends goes through here one message at a time, and is
// sent straight on to every device in the room, the sender included (that
// echo is how the sender knows it arrived). A file's bytes aren't sent on:
// devices are told about it, and download it from here when someone asks.
//
// All of it is ciphertext (see model.ts): the room is keyed by an id the
// page derives from the room code, and never sees the code or the key.

import { DurableObject } from "cloudflare:workers";
import { CHUNK_BYTES, joinFrame, parseBinary, parseOp, Refusal, type Clip, type ClipOp, type EditOp, type Op } from "./model";
import type { Env } from "./index";
import type { Answer } from "./budget";

// Open connections per room.
export const MAX_CONNECTIONS = 20;
// What a room keeps: up to MAX_CLIPS clips and MAX_ROOM_BYTES in all, of
// which up to MAX_INLINE_ROOM_BYTES is text and pictures (every device is
// sent those whole when it opens the room, so they stay well under what a
// connection can take in one go). Past any of these, the oldest go.
// Everything a clip takes counts, not only its body: its encrypted details
// and sender too, and a little for the row (CLIP_OVERHEAD); a room counts
// ROOM_OVERHEAD for itself, even empty.
export const MAX_CLIPS = 2000;
export const MAX_ROOM_BYTES = 500 * 1024 * 1024;
export const MAX_INLINE_ROOM_BYTES = 100 * 1024 * 1024;
export const CLIP_OVERHEAD = 128;
export const ROOM_OVERHEAD = 64 * 1024;
const CLIP_BYTES_SQL = `size + LENGTH(meta) + LENGTH(by) + COALESCE(LENGTH(nonce), 0) + ${CLIP_OVERHEAD}`;
// What's kept how long. A big clip (over BIG_CLIP_BYTES as stored: 5 MiB,
// plus the encryption's IV and tag) has its body deleted once its room has
// gone this long without being opened or posted to (each use starts the
// week again), to free up space: the clip stays, with its encrypted name, as
// a note that it was (size 0). Anything smaller (text, pictures, small
// files) stays as long as the room. A room, with everything in it, is
// removed this long after it was last opened or posted to (never while a
// device has it open: it's looked at again later).
export const BIG_CLIP_BYTES = 5 * 1024 * 1024 + 28;
export const CLIP_TTL_MS = 7 * 24 * 3600_000;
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

// v: the storage layout (3: end-to-end encrypted). title: the room's name,
// encrypted ("" or missing: none).
interface Meta {
  code: string;
  created: number;
  used: number;
  v?: number;
  title?: string;
}

// What each socket carries through hibernation. `ip`: the device's network
// address, so what it sends counts to that address's daily share (see
// budget.ts); "" when not known. (Missing on sockets from before.)
interface Conn {
  id: string;
  name: string;
  ip?: string;
  tokens: number;
  at: number;
  strikes: number;
}

type Row = {
  id: number;
  meta: string;
  inline: number;
  data: ArrayBuffer | null;
  size: number;
  by: string;
  src: string;
  at: number;
  nonce: string | null;
};

// An inline clip's encrypted body is in `data`; a file's is in `chunks`,
// CHUNK_BYTES a row. `by` is the sender's name, encrypted.
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS clips (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    meta TEXT NOT NULL,
    inline INTEGER NOT NULL,
    data BLOB,
    size INTEGER NOT NULL,
    by TEXT NOT NULL,
    src TEXT NOT NULL,
    at INTEGER NOT NULL,
    nonce TEXT UNIQUE
  )`,
  "CREATE TABLE IF NOT EXISTS chunks (clip INTEGER NOT NULL, seq INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (clip, seq))",
];
const LAYOUT = 3;

function toClip(r: Omit<Row, "data">): Clip {
  return { id: r.id, meta: r.meta, inline: !!r.inline, size: r.size, by: r.by, from: r.src, at: r.at, ...(r.nonce && { nonce: r.nonce }) };
}

// A clip as a binary message: its JSON, then (inline) its encrypted body.
const clipFrame = (r: Row) => joinFrame({ t: "clip", clip: toClip(r) }, r.inline && r.data ? new Uint8Array(r.data) : undefined);

// The room's meta (null: no such room). A room made before rooms were
// encrypted holds readable clips under a short code: it's emptied and
// removed instead (its code is returned as `wiped`, to take it off the
// budget), and its page is told it's gone.
export async function upgrade(storage: DurableObjectStorage): Promise<{ meta: Meta | null; wiped?: string }> {
  const meta = (await storage.get<Meta>("meta")) ?? null;
  if (!meta || (meta.v ?? 1) >= LAYOUT) return { meta };
  await storage.deleteAlarm();
  await storage.deleteAll();
  return { meta: null, wiped: meta.code };
}

export class Room extends DurableObject<Env> {
  private meta: Meta | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
    // Only a read, for an id that isn't a room: looking one up must not
    // leave storage behind. The tables are made when the room is.
    void ctx.blockConcurrencyWhile(async () => {
      const { meta, wiped } = await upgrade(ctx.storage);
      this.meta = meta;
      if (wiped) await this.budget.record(wiped, 0).catch(() => {});
    });
  }

  private get sql() {
    return this.ctx.storage.sql;
  }

  private get budget() {
    return this.env.BUDGET.getByName("all");
  }

  // ---- Called by the Worker -------------------------------------------------

  // A new room's id (the page made it from a fresh random code): true if the
  // room is new (and now exists), false if the id is taken.
  async create(code: string): Promise<boolean> {
    if (this.meta) return false;
    const now = Date.now();
    for (const s of SCHEMA) this.sql.exec(s);
    this.meta = { code, created: now, used: now, v: LAYOUT };
    await this.ctx.storage.put("meta", this.meta);
    await this.ctx.storage.setAlarm(this.nextCheck());
    await this.report(); // an empty room takes space too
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
    return file ? this.download(Number(file[1])) : this.accept(request);
  }

  private async accept(request: Request): Promise<Response> {
    const meta = this.meta!;
    if (this.ctx.getWebSockets().length >= MAX_CONNECTIONS) return new Response("this room is full", { status: 503 });
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    const ip = request.headers.get("CF-Connecting-IP") ?? "";
    const conn: Conn = { id: crypto.randomUUID().slice(0, 8), name: "", ip, tokens: RATE_BURST, at: Date.now(), strikes: 0 };
    server.serializeAttachment(conn);
    // The room, then each clip oldest first (one message each, so no message
    // gets too big), then "synced": the page now has all of it.
    // (How full it is, and whether any clip is big, in one pass.)
    const { bytes, big } = this.sql
      .exec<{ bytes: number; big: number }>(`SELECT COALESCE(SUM(${CLIP_BYTES_SQL}), 0) AS bytes, COALESCE(MAX(size), 0) > ? AS big FROM clips`, BIG_CLIP_BYTES)
      .one();
    const peers = this.peers();
    this.send(server, { t: "room", you: conn.id, title: meta.title ?? "", peers, ttl: CLIP_TTL_MS, big: BIG_CLIP_BYTES, roomTtl: ROOM_TTL_MS, bytes, maxBytes: MAX_ROOM_BYTES });
    for (const r of this.sql.exec<Row>("SELECT * FROM clips ORDER BY id")) this.sendRaw(server, clipFrame(r));
    this.send(server, { t: "synced" });
    this.broadcast({ t: "peers", peers });
    await this.touch(!!big);
    return new Response(null, { status: 101, webSocket: client });
  }

  // A file, read out of its rows one at a time as the download goes.
  private download(id: number): Response {
    const row = this.sql.exec<{ id: number; size: number }>("SELECT id, size FROM clips WHERE id = ? AND inline = 0 AND size > 0", id).toArray()[0];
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
        // Ciphertext: the page decrypts it and saves it under its real name.
        "Content-Type": "application/octet-stream",
        "Content-Length": String(row.size),
        "Content-Disposition": `attachment; filename="clip-${row.id}.bin"`,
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
    const conn = this.admit(ws, frame);
    if (!conn) return;
    let op: Op | ClipOp | EditOp | null;
    try {
      op = typeof frame === "string" ? parseOp(frame) : parseBinary(frame);
    } catch (e) {
      if (!(e instanceof Refusal)) throw e;
      return this.send(ws, { t: "error", message: e.message, ...about(frame), ...(e.nonce && { nonce: e.nonce }) });
    }
    if (!op) return this.send(ws, { t: "error", message: "That message wasn't understood. Reload the page.", ...about(frame) });
    switch (op.t) {
      case "clip":
        return this.add(ws, conn, op);
      case "edit":
        return this.edit(ws, conn, op);
      case "delete": {
        const gone = this.remove("id = ?", op.id);
        if (gone.length) this.broadcast({ t: "deleted", ids: gone });
        return this.report();
      }
      case "clear":
        this.sql.exec("DELETE FROM clips");
        this.sql.exec("DELETE FROM chunks");
        this.broadcast({ t: "cleared" });
        await this.report(0);
        return this.touch();
      case "name":
        conn.name = op.name;
        ws.serializeAttachment(conn);
        return this.broadcastPeers();
      case "title":
        // The room's name: kept with the room, and every device told.
        this.meta.title = op.title;
        await this.ctx.storage.put("meta", this.meta);
        return this.broadcast({ t: "title", title: op.title });
      case "got":
        // Passed on as it is, to the others: sealed, and nothing kept.
        return this.broadcast({ t: "got", got: op.got }, ws);
    }
  }

  private async add(ws: WebSocket, conn: Conn, op: ClipOp) {
    // Sent again after a dropped connection: it's already here.
    if (this.resent(ws, op.nonce)) return;
    const size = op.body.byteLength;
    // Room in Clipboard as a whole first (counted before this room makes
    // space by letting old clips go, so it errs on the safe side).
    const adds = size + op.meta.length + conn.name.length + (op.nonce?.length ?? 0) + CLIP_OVERHEAD;
    const room = await this.reserve(this.totalBytes() + adds, adds, conn);
    if (room !== true) return this.send(ws, { t: "error", message: room, for: "clip", nonce: op.nonce });
    // (Sent twice at once, from two sockets: the other one got here first.)
    if (this.resent(ws, op.nonce)) return;
    // (Its body isn't read back: it's in hand.)
    const row = this.sql
      .exec<Omit<Row, "data">>(
        "INSERT INTO clips (meta, inline, data, size, by, src, at, nonce) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id, meta, inline, size, by, src, at, nonce",
        op.meta,
        op.inline ? 1 : 0,
        op.inline ? op.body.slice().buffer : null,
        size,
        conn.name,
        conn.id,
        Date.now(),
        op.nonce ?? null,
      )
      .one();
    if (!op.inline)
      for (let seq = 0, at = 0; at < size; seq++, at += CHUNK_BYTES)
        this.sql.exec("INSERT INTO chunks (clip, seq, data) VALUES (?, ?, ?)", row.id, seq, op.body.slice(at, at + CHUNK_BYTES).buffer);
    const { dropped, bytes } = this.trim(row.id);
    if (dropped.length) this.broadcast({ t: "deleted", ids: dropped, full: true }); // (to make room: pages say so)
    this.broadcastRaw(joinFrame({ t: "clip", clip: toClip(row) }, op.inline ? op.body : undefined));
    await this.report(bytes);
    await this.touch();
  }

  // A clip with this nonce is here already: sent back to `ws` (true).
  private resent(ws: WebSocket, nonce?: string): boolean {
    const had = nonce ? this.sql.exec<Row>("SELECT * FROM clips WHERE nonce = ?", nonce).toArray()[0] : undefined;
    if (had) this.sendRaw(ws, clipFrame(had));
    return !!had;
  }

  // Whether Clipboard as a whole has room for this one to hold `total`
  // bytes, `adds` more than now, sent by `conn`: true, or what to tell the
  // sender.
  private async reserve(total: number, adds: number, conn: Conn): Promise<true | string> {
    let answer: Answer;
    try {
      answer = await this.budget.reserve(this.meta!.code, { total, adds, address: conn.ip ?? "", created: this.meta!.created });
    } catch {
      return "Couldn't save that just now. Try again.";
    }
    if (answer === "quota") return "That's more than one network can send in a day. Try again tomorrow.";
    return answer === true || "Clipboard is out of space right now. Try something smaller, or try again later.";
  }

  // Keep within the room's limits (MAX_CLIPS, MAX_ROOM_BYTES,
  // MAX_INLINE_ROOM_BYTES), letting the oldest go; `keep` (the clip just
  // added or changed) always stays. The ids that went, and what the clips
  // take then (as clipBytes). The table is read once; each clip let go is
  // taken off what it counted.
  private trim(keep: number): { dropped: number[]; bytes: number } {
    const dropped: number[] = [];
    let { n, bytes, inl } = this.sql
      .exec<{ n: number; bytes: number; inl: number }>(
        `SELECT COUNT(*) AS n, COALESCE(SUM(${CLIP_BYTES_SQL}), 0) AS bytes, COALESCE(SUM(CASE WHEN inline = 1 THEN size ELSE 0 END), 0) AS inl FROM clips`,
      )
      .one();
    while (n > 1) {
      const only = n > MAX_CLIPS || bytes > MAX_ROOM_BYTES ? "" : inl > MAX_INLINE_ROOM_BYTES ? "inline = 1 AND " : null;
      if (only === null) break;
      const gone = this.sql
        .exec<{ id: number; inline: number; size: number; b: number }>(
          `DELETE FROM clips WHERE id = (SELECT MIN(id) FROM clips WHERE ${only}id != ?) RETURNING id, inline, size, ${CLIP_BYTES_SQL} AS b`,
          keep,
        )
        .toArray(); // (never none: with two clips or more, there's one to let go; `keep` alone can't be over the limits)
      for (const g of gone) {
        this.sql.exec("DELETE FROM chunks WHERE clip = ?", g.id);
        dropped.push(g.id);
        n--;
        bytes -= g.b;
        if (g.inline === 1) inl -= g.size;
      }
    }
    return { dropped, bytes };
  }

  // A clip changed (its title, a file's name, or a text's or picture's
  // body): kept in its place, under its id, and sent again to everyone. When
  // it goes stays as it was: 7 days from when it was first posted.
  private async edit(ws: WebSocket, conn: Conn, op: EditOp) {
    const row = this.sql.exec<{ inline: number; size: number; meta: string }>("SELECT inline, size, meta FROM clips WHERE id = ?", op.id).toArray()[0];
    const of = { for: "edit", id: op.id };
    if (!row) return this.send(ws, { t: "error", message: "That clip is gone: someone deleted it.", ...of });
    if (op.body && !row.inline) return this.send(ws, { t: "error", message: "A file can be renamed, but not changed.", ...of });
    const size = op.body ? op.body.byteLength : row.size;
    const grows = size - row.size + (op.meta.length - row.meta.length);
    if (grows > 0) {
      const room = await this.reserve(this.totalBytes() + grows, grows, conn);
      if (room !== true) return this.send(ws, { t: "error", message: room, ...of });
    }
    // A rename leaves the size as it is now, not as it was read above: a big
    // file's body may have been let go (size 0) while this waited.
    const updated = this.sql
      .exec<Row>(
        "UPDATE clips SET meta = ?, data = COALESCE(?, data), size = COALESCE(?, size) WHERE id = ? RETURNING *",
        op.meta,
        op.body ? op.body.slice().buffer : null,
        op.body ? size : null,
        op.id,
      )
      .toArray()[0];
    if (!updated) return this.send(ws, { t: "error", message: "That clip is gone: someone deleted it.", ...of }); // while this waited
    const { dropped, bytes } = this.trim(op.id);
    if (dropped.length) this.broadcast({ t: "deleted", ids: dropped, full: true }); // (to make room: pages say so)
    this.broadcastRaw(clipFrame(updated));
    await this.report(bytes);
    await this.touch();
  }

  // Delete the clips matching `where`, with their files' rows; their ids.
  private remove(where: string, ...params: (string | number)[]): number[] {
    const ids = this.sql.exec<{ id: number }>(`DELETE FROM clips WHERE ${where} RETURNING id`, ...params).toArray().map((r) => r.id);
    for (const id of ids) this.sql.exec("DELETE FROM chunks WHERE clip = ?", id);
    return ids;
  }

  // What the room's clips take (body, details, sender): what MAX_ROOM_BYTES
  // limits, and what pages show as how full the room is.
  private clipBytes(): number {
    return this.sql.exec<{ n: number }>(`SELECT COALESCE(SUM(${CLIP_BYTES_SQL}), 0) AS n FROM clips`).one().n;
  }

  // All the room takes: its clips and the room itself.
  private totalBytes(): number {
    return ROOM_OVERHEAD + this.clipBytes();
  }

  // Tell every device how full the room is now, and the budget what it
  // holds: `bytes` as clipBytes, when the caller has just worked it out.
  private async report(bytes = this.clipBytes()) {
    this.broadcast({ t: "usage", bytes });
    try {
      await this.budget.record(this.meta!.code, ROOM_OVERHEAD + bytes);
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

  // When to look again: when the room's big clips are due to be emptied
  // (a week after it was last used), or else when the room is due to go.
  private nextCheck(big = this.hasBigClips()): number {
    const used = this.meta!.used;
    return used + (big ? CLIP_TTL_MS : ROOM_TTL_MS); // (a week is sooner than 30 days)
  }

  private hasBigClips(): boolean {
    return this.sql.exec("SELECT 1 FROM clips WHERE size > ? LIMIT 1", BIG_CLIP_BYTES).toArray().length > 0;
  }

  private async touch(big?: boolean) {
    this.meta!.used = Date.now();
    await this.ctx.storage.put("meta", this.meta);
    await this.ctx.storage.setAlarm(this.nextCheck(big));
  }

  async alarm() {
    if (!this.meta) return;
    const now = Date.now();
    // A week since the room was last used: its big clips' bodies go, and
    // every device is told.
    const emptied =
      now >= this.meta.used + CLIP_TTL_MS
        ? this.sql.exec<Row>("UPDATE clips SET data = NULL, size = 0 WHERE size > ? RETURNING *", BIG_CLIP_BYTES).toArray()
        : [];
    if (emptied.length) {
      this.sql.exec("DELETE FROM chunks WHERE clip IN (SELECT id FROM clips WHERE size = 0)");
      for (const r of emptied) this.broadcastRaw(clipFrame(r));
      await this.report();
    }
    if (now < this.meta.used + ROOM_TTL_MS) return this.ctx.storage.setAlarm(this.nextCheck());
    if (this.ctx.getWebSockets().length) return this.ctx.storage.setAlarm(now + RECHECK_MS);
    // Unused for 30 days: the room goes, and everything in it.
    await this.budget.record(this.meta.code, 0).catch(() => {});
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
    this.broadcastRaw(JSON.stringify(msg), except);
  }

  private broadcastRaw(text: string | ArrayBuffer, except?: WebSocket) {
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
    this.sendRaw(ws, JSON.stringify(msg));
  }

  private sendRaw(ws: WebSocket, msg: string | ArrayBuffer) {
    try {
      ws.send(msg);
    } catch {
      // closing - its close handler tidies up
    }
  }

  // Token bucket: the connection (as now kept) if this message may go
  // through, else null.
  private admit(ws: WebSocket, frame: string | ArrayBuffer): Conn | null {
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
    if (ok) return c;
    if (c.strikes >= RATE_STRIKES) ws.close(1008, "too many messages");
    else this.send(ws, { t: "error", message: "Slow down a little.", ...about(frame) });
    return null;
  }
}

// What a refused message was, so the page can tell which of what it's
// waiting on was refused (and leave the rest waiting): `for` its kind
// ("clip", "edit", "title", "name", "delete", "clear"), with an edit's clip
// `id` and a clip's `nonce`. Only looked for near the start, where the page
// puts them (ahead of the text, which could hold anything; in a file
// message, in the JSON before the file).
export function about(frame: string | ArrayBuffer): { for?: string; id?: number; nonce?: string } {
  const head = typeof frame === "string" ? frame.slice(0, 200) : new TextDecoder().decode(new Uint8Array(frame, 0, Math.min(frame.byteLength, 300)));
  const kind = head.match(/"t":"(clip|edit|title|name|delete|clear|got)"/)?.[1];
  const nonce = head.match(/"nonce":"([A-Za-z0-9_-]{8,40})"/)?.[1];
  const id = kind === "edit" ? Number(head.match(/"id":(\d{1,15})[,}]/)?.[1]) : NaN;
  return { ...(kind && { for: kind }), ...(Number.isSafeInteger(id) && id > 0 && { id }), ...(nonce && { nonce }) };
}
