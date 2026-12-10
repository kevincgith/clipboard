// Clipboard. Copyright (C) 2026 Kevin Chan. https://github.com/kevincgith/clipboard
// Licensed under the GNU AGPL-3.0 only (see LICENSE), with an added term under its
// section 7(b): copies must keep the visible "Made by Kevin Chan" credit (see NOTICE).

// What a page may send a room, and the checks on it. Pure: no storage, no
// sockets, so it can be tested on its own.
//
// Everything is end-to-end encrypted: the page turns the room code (which
// never leaves the browser) into an AES-GCM key and a room id, and only the
// id is sent here. So this server sees, and keeps, only ciphertext: it can't
// tell text from a picture from a file, nor read names. It checks sizes and
// shapes, nothing more.

// A room's id: 128 bits, as 32 lowercase hex characters, derived from the
// code in the browser.
export const ID_RE = /^[0-9a-f]{32}$/;

// A clip is a small encrypted `meta` (what it is: text, a picture, a file
// and its name), plus an encrypted body. An inline body (text, a picture) is
// sent to every device with the clip; any other (a file) is kept here and
// downloaded when someone asks.
// (Room for a PDF's first page, as a small picture, in a file's meta.)
export const MAX_META_CHARS = 32 * 1024; // base64
export const MAX_INLINE_BYTES = 1024 * 1024 + 1024; // 1 MiB of text or picture, plus the encryption's IV and tag, with room to spare
export const MAX_FILE_BYTES = 20 * 1024 * 1024 + 1024; // 20 MiB of file, likewise
// A file's body is kept in rows this big (a Durable Object row can be 8 MB
// at most; a message it receives, 32 MiB).
export const CHUNK_BYTES = 1024 * 1024;
export const MAX_CLIP_HEAD = MAX_META_CHARS + 4096;
// A device's name, encrypted (base64). "" until the page sends it.
export const MAX_NAME_CHARS = 256;
// The room's name, encrypted (base64), shared by every device in it; ""
// for none.
export const MAX_ROOM_TITLE_CHARS = 512;
// JSON messages are small: a name, a delete, a clear.
export const MAX_JSON_FRAME = 1024;
// A nonce: the sender's own id for a clip, so a clip sent again after a
// dropped connection isn't added twice.
const NONCE_RE = /^[A-Za-z0-9_-]{8,40}$/;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export const isBase64 = (s: unknown, max: number): s is string => typeof s === "string" && s.length > 0 && s.length <= max && BASE64_RE.test(s);
const nonceOf = (n: unknown) => (typeof n === "string" && NONCE_RE.test(n) ? n : undefined);

// A clip as every device is told about it. `data` (inline only) is the
// encrypted body; a file's is downloaded.
export interface Clip {
  id: number;
  meta: string;
  inline: boolean;
  size: number;
  by: string;
  from: string;
  at: number;
  nonce?: string;
}

export interface ClipOp {
  t: "clip";
  meta: string;
  inline: boolean;
  nonce?: string;
  body: Uint8Array;
}

// A change to a clip already in the room: a new encrypted `meta` (a new
// title or file name), and for an inline clip (text, a picture) optionally a
// new encrypted body. `body` null: the body stays as it is.
export interface EditOp {
  t: "edit";
  id: number;
  meta: string;
  body: Uint8Array | null;
}

// `got`: what a device has received, sealed (which clips, and who it is:
// only the devices in the room can read it, or make one), passed on to the
// others so a sender can see where its clips arrived.
export const MAX_GOT_CHARS = 512;
export type Op = { t: "delete"; id: number } | { t: "clear" } | { t: "name"; name: string } | { t: "title"; title: string } | { t: "got"; got: string };

// A change that can't be made; its message is shown to the person. `nonce`:
// the refused clip's, when known, so the page can stop waiting for it.
export class Refusal extends Error {
  constructor(message: string, readonly nonce?: string) {
    super(message);
  }
}

// A 4-byte big-endian length, that many bytes of JSON, then the rest: the
// shape of every binary message, both ways. Null if it isn't one.
export function splitFrame(frame: ArrayBuffer): { head: Record<string, unknown>; body: Uint8Array } | null {
  if (frame.byteLength < 4) return null;
  const len = new DataView(frame).getUint32(0);
  if (len < 2 || len > MAX_CLIP_HEAD || 4 + len > frame.byteLength) return null;
  try {
    const head = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(new Uint8Array(frame, 4, len)));
    return head && typeof head === "object" && !Array.isArray(head) ? { head, body: new Uint8Array(frame, 4 + len) } : null;
  } catch {
    return null;
  }
}

export function joinFrame(head: object, body: Uint8Array = new Uint8Array(0)): ArrayBuffer {
  const h = new TextEncoder().encode(JSON.stringify(head));
  const out = new Uint8Array(4 + h.byteLength + body.byteLength);
  new DataView(out.buffer).setUint32(0, h.byteLength);
  out.set(h, 4);
  out.set(body, 4 + h.byteLength);
  return out.buffer;
}

// A binary message from a page: a clip, {t: "clip", nonce, meta, inline}
// then its encrypted body. Null if it isn't one at all; throws a Refusal
// (with the nonce, when it could be read) for one that's too big or empty.
export function parseClipFrame(frame: ArrayBuffer): ClipOp | null {
  const parts = splitFrame(frame);
  return parts && clipOf(parts);
}
function clipOf({ head, body }: { head: Record<string, unknown>; body: Uint8Array }): ClipOp | null {
  if (head.t !== "clip" || typeof head.inline !== "boolean" || !isBase64(head.meta, MAX_META_CHARS)) return null;
  const nonce = nonceOf(head.nonce);
  if (body.byteLength < 28) throw new Refusal("That clip is empty.", nonce); // AES-GCM: a 12-byte IV and a 16-byte tag at least
  if (body.byteLength > (head.inline ? MAX_INLINE_BYTES : MAX_FILE_BYTES))
    throw new Refusal(head.inline ? "That's too big to send." : "Files can be up to 20 MB.", nonce);
  return { t: "clip", meta: head.meta, inline: head.inline, nonce, body };
}

// A binary message from a page: an edit, {t: "edit", id, meta} then the new
// encrypted body, or nothing to keep the body. Null if it isn't one; throws a
// Refusal for a body that's too small or too big.
export function parseEditFrame(frame: ArrayBuffer): EditOp | null {
  const parts = splitFrame(frame);
  return parts && editOf(parts);
}
function editOf({ head, body }: { head: Record<string, unknown>; body: Uint8Array }): EditOp | null {
  if (head.t !== "edit" || !Number.isSafeInteger(head.id) || (head.id as number) <= 0 || !isBase64(head.meta, MAX_META_CHARS)) return null;
  if (!body.byteLength) return { t: "edit", id: head.id as number, meta: head.meta, body: null };
  if (body.byteLength < 28) throw new Refusal("That clip is empty.");
  if (body.byteLength > MAX_INLINE_BYTES) throw new Refusal("That's too big to send.");
  return { t: "edit", id: head.id as number, meta: head.meta, body };
}

// Either binary message, its header read once.
export function parseBinary(frame: ArrayBuffer): ClipOp | EditOp | null {
  const parts = splitFrame(frame);
  return parts && (parts.head.t === "clip" ? clipOf(parts) : parts.head.t === "edit" ? editOf(parts) : null);
}

// A JSON message from a page: an Op, or null if it isn't one.
export function parseOp(frame: string): Op | null {
  if (frame.length > MAX_JSON_FRAME) return null;
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(frame);
  } catch {
    return null;
  }
  if (!m || typeof m !== "object") return null;
  switch (m.t) {
    case "delete":
      return Number.isSafeInteger(m.id) && (m.id as number) > 0 ? { t: "delete", id: m.id as number } : null;
    case "clear":
      return { t: "clear" };
    case "name":
      return isBase64(m.name, MAX_NAME_CHARS) ? { t: "name", name: m.name } : null;
    case "title":
      return m.title === "" || isBase64(m.title, MAX_ROOM_TITLE_CHARS) ? { t: "title", title: m.title as string } : null;
    case "got":
      return isBase64(m.got, MAX_GOT_CHARS) ? { t: "got", got: m.got } : null;
    default:
      return null;
  }
}
