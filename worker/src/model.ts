// What a room holds and what a page may send it. Pure: no storage, no
// sockets, so it can be tested on its own.

// Room codes: 6 characters with no look-alikes (no 0/O, 1/I/L, 2/Z, 5/S, 8/B).
export const CODE_ALPHABET = "34679ACDEFGHJKMNPQRTUVWXY";
export const CODE_LENGTH = 6;

// A text clip may be up to this many bytes of UTF-8.
export const MAX_TEXT_BYTES = 256 * 1024;
// An image clip is sent as base64, up to this many characters (about 660 KB
// of image). The page shrinks bigger images before sending them, and the
// whole message stays under 1 MiB, the smallest WebSocket message limit a
// browser or Cloudflare has had.
export const MAX_IMAGE_CHARS = 900_000;
export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
export type ImageType = (typeof IMAGE_TYPES)[number];
// A message bigger than this isn't parsed at all.
export const MAX_FRAME = MAX_IMAGE_CHARS + 4096;
// A device's name, as shown to the others in the room.
export const MAX_NAME = 30;
export const DEFAULT_NAME = "Someone";
// A nonce: the sender's own id for a clip, so a clip sent again after a
// dropped connection isn't added twice.
const NONCE_RE = /^[A-Za-z0-9_-]{8,40}$/;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

// A file clip: any file up to this size, sent as one binary message (under
// the 32 MiB a Durable Object can receive) and kept in 1 MiB rows (under
// its 8 MB row limit).
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const CHUNK_BYTES = 1024 * 1024;
const MAX_FILE_HEAD = 2048;
export const MAX_FILE_NAME = 200;

export type Clip =
  | { id: number; kind: "text"; text: string; by: string; from: string; at: number; nonce?: string }
  | { id: number; kind: "image"; mime: ImageType; data: string; w: number; h: number; by: string; from: string; at: number; nonce?: string }
  | { id: number; kind: "file"; name: string; mime: string; size: number; by: string; from: string; at: number; nonce?: string };

// A file's name with no control characters or path separators, cut to
// MAX_FILE_NAME; "file" if nothing is left.
export function cleanFileName(s: unknown): string {
  if (typeof s !== "string") return "file";
  const name = [...s.replace(/[\p{Cc}\p{Cf}/\\]/gu, " ").replace(/\s+/g, " ").trim()].slice(0, MAX_FILE_NAME).join("").trim();
  return name.replace(/^\.+$/, "") || "file";
}

// A media type as the browser gave it, if it looks like one; otherwise
// application/octet-stream. Only ever shown, never served as.
export function cleanMime(s: unknown): string {
  return typeof s === "string" && s.length <= 100 && /^[a-z0-9][\w.+-]*\/[\w.+-]+$/i.test(s) ? s.toLowerCase() : "application/octet-stream";
}

export interface FileOp {
  t: "file";
  name: string;
  mime: string;
  nonce?: string;
  bytes: Uint8Array;
}

// A binary message from a page: a file. It is a 4-byte length (big-endian),
// that many bytes of JSON {t: "file", nonce, name, mime}, then the file.
// Null if it isn't one at all; throws a Refusal (with the nonce, when it
// could be read) for one that's too big or empty.
export function parseFileFrame(frame: ArrayBuffer): FileOp | null {
  if (frame.byteLength < 4) return null;
  const headLen = new DataView(frame).getUint32(0);
  if (headLen < 2 || headLen > MAX_FILE_HEAD || 4 + headLen > frame.byteLength) return null;
  let head: Record<string, unknown>;
  try {
    head = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(new Uint8Array(frame, 4, headLen)));
  } catch {
    return null;
  }
  if (!head || typeof head !== "object" || head.t !== "file") return null;
  const nonce = nonceOf(head.nonce);
  const bytes = new Uint8Array(frame, 4 + headLen);
  if (bytes.byteLength === 0) throw new Refusal("That file is empty.", nonce);
  if (bytes.byteLength > MAX_FILE_BYTES) throw new Refusal(`Files can be up to ${MAX_FILE_BYTES / 1024 / 1024} MB.`, nonce);
  return { t: "file", name: cleanFileName(head.name), mime: cleanMime(head.mime), nonce, bytes };
}


export type Op =
  | { t: "text"; text: string; nonce?: string }
  | { t: "image"; mime: ImageType; data: string; w: number; h: number; nonce?: string }
  | { t: "delete"; id: number }
  | { t: "clear" }
  | { t: "name"; name: string };

// A change that can't be made; its message is shown to the person. `nonce`:
// the refused clip's, when known, so the page can stop waiting for it.
export class Refusal extends Error {
  constructor(message: string, readonly nonce?: string) {
    super(message);
  }
}

// A name with no control characters, runs of spaces, or angle brackets, cut
// to MAX_NAME; "" if nothing is left.
export function cleanName(s: unknown): string {
  if (typeof s !== "string") return "";
  return [...s.replace(/[\p{Cc}\p{Cf}<>]/gu, " ").replace(/\s+/g, " ").trim()].slice(0, MAX_NAME).join("").trim();
}

export const utf8Bytes = (s: string) => new TextEncoder().encode(s).byteLength;

// The image's first bytes, to check they really are the type it says.
function looksLike(mime: ImageType, data: string): boolean {
  let head: string;
  try {
    head = atob(data.slice(0, 16));
  } catch {
    return false;
  }
  const b = [...head].map((c) => c.charCodeAt(0));
  const starts = (...sig: number[]) => sig.every((x, i) => b[i] === x);
  switch (mime) {
    case "image/png":
      return starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
    case "image/jpeg":
      return starts(0xff, 0xd8, 0xff);
    case "image/gif":
      return starts(0x47, 0x49, 0x46, 0x38);
    case "image/webp":
      return starts(0x52, 0x49, 0x46, 0x46) && head.slice(8, 12) === "WEBP";
  }
}

const dimension = (n: unknown) => (Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 30000 ? (n as number) : null);
const nonceOf = (n: unknown) => (typeof n === "string" && NONCE_RE.test(n) ? n : undefined);

// A message from a page: an Op, or null if it isn't one at all. Throws a
// Refusal for one that is understood but can't be taken (too big, empty...).
export function parseOp(frame: string): Op | null {
  if (frame.length > MAX_FRAME) throw new Refusal("That's too big to send.");
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(frame);
  } catch {
    return null;
  }
  if (!m || typeof m !== "object") return null;
  switch (m.t) {
    case "text": {
      if (typeof m.text !== "string") return null;
      if (!m.text.trim()) throw new Refusal("There's nothing to send.");
      if (utf8Bytes(m.text) > MAX_TEXT_BYTES) throw new Refusal(`Text can be up to ${MAX_TEXT_BYTES / 1024} KB.`);
      return { t: "text", text: m.text, nonce: nonceOf(m.nonce) };
    }
    case "image": {
      const mime = IMAGE_TYPES.find((x) => x === m.mime);
      const w = dimension(m.w), h = dimension(m.h);
      if (!mime || typeof m.data !== "string" || w === null || h === null) return null;
      if (m.data.length > MAX_IMAGE_CHARS) throw new Refusal("That image is too big to send.");
      if (!m.data || m.data.length % 4 !== 0 || !BASE64_RE.test(m.data) || !looksLike(mime, m.data)) throw new Refusal("That image couldn't be read.");
      return { t: "image", mime, data: m.data, w, h, nonce: nonceOf(m.nonce) };
    }
    case "delete":
      return Number.isSafeInteger(m.id) && (m.id as number) > 0 ? { t: "delete", id: m.id as number } : null;
    case "clear":
      return { t: "clear" };
    case "name":
      return typeof m.name === "string" ? { t: "name", name: cleanName(m.name) || DEFAULT_NAME } : null;
    default:
      return null;
  }
}
