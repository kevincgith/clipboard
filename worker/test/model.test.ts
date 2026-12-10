// The checks on what a page may send (src/model.ts), and how a refused
// message is tagged so the page knows which of its sends was refused
// (`about` in src/room.ts). Pure functions: no room needed.

import { describe, expect, it } from "vitest";
import {
  CHUNK_BYTES,
  isBase64,
  joinFrame,
  MAX_FILE_BYTES,
  MAX_INLINE_BYTES,
  MAX_JSON_FRAME,
  MAX_META_CHARS,
  MAX_CLIP_HEAD,
  MAX_NAME_CHARS,
  MAX_ROOM_TITLE_CHARS,
  parseClipFrame,
  parseEditFrame,
  parseOp,
  Refusal,
  splitFrame,
} from "../src/model";
import { about } from "../src/room";
import { META, pattern } from "./helpers";

// A frame from its parts: a 4-byte length (which may lie), then the bytes.
function rawFrame(len: number, head: Uint8Array, body: Uint8Array = new Uint8Array(0)): ArrayBuffer {
  const out = new Uint8Array(4 + head.byteLength + body.byteLength);
  new DataView(out.buffer).setUint32(0, len);
  out.set(head, 4);
  out.set(body, 4 + head.byteLength);
  return out.buffer;
}
const utf8 = (s: string) => new TextEncoder().encode(s);
const headOnly = (s: string) => rawFrame(utf8(s).byteLength, utf8(s));
// A base64 string exactly `n` characters long (n a multiple of 4).
const b64 = (n: number) => "QUJD".repeat(n / 4);

function thrown(f: () => unknown): Refusal | null {
  try {
    f();
  } catch (e) {
    if (e instanceof Refusal) return e;
    throw e;
  }
  return null;
}

describe("binary frames", () => {
  it("round-trip a head and a body, the length first and big-endian", () => {
    const frame = joinFrame({ t: "clip", n: 1 }, pattern(300));
    const head = utf8(JSON.stringify({ t: "clip", n: 1 }));
    expect(new DataView(frame).getUint32(0)).toBe(head.byteLength);
    expect([...new Uint8Array(frame, 0, 4)]).toEqual([0, 0, 0, head.byteLength]);
    const parts = splitFrame(frame)!;
    expect(parts.head).toEqual({ t: "clip", n: 1 });
    expect([...parts.body]).toEqual([...pattern(300)]);
    // No body: an empty one.
    expect(splitFrame(joinFrame({ t: "x" }))!.body.byteLength).toBe(0);
  });

  it("aren't anything when too short to hold a length", () => {
    expect(splitFrame(new ArrayBuffer(0))).toBeNull();
    expect(splitFrame(new Uint8Array([0, 0, 2]).buffer)).toBeNull();
  });

  it("aren't anything when the length is too small, too big, or runs past the end", () => {
    expect(splitFrame(rawFrame(0, new Uint8Array(0)))).toBeNull();
    expect(splitFrame(rawFrame(1, utf8("{")))).toBeNull();
    expect(splitFrame(headOnly("{}"))).toEqual({ head: {}, body: new Uint8Array(0) }); // 2: the smallest that can be
    const big = utf8(JSON.stringify({ t: "clip", pad: "x".repeat(MAX_CLIP_HEAD) }));
    expect(splitFrame(rawFrame(big.byteLength, big))).toBeNull(); // over MAX_CLIP_HEAD
    const justFits = utf8(JSON.stringify({ pad: "x".repeat(MAX_CLIP_HEAD - 10) }));
    expect(justFits.byteLength).toBe(MAX_CLIP_HEAD);
    expect(splitFrame(rawFrame(MAX_CLIP_HEAD, justFits))).not.toBeNull();
    expect(splitFrame(rawFrame(40, utf8('{"t":"clip"}')))).toBeNull(); // says 40, has 12
    expect(splitFrame(rawFrame(0xffffffff, utf8("{}")))).toBeNull();
  });

  it("aren't anything when the head isn't a JSON object in valid UTF-8", () => {
    expect(splitFrame(headOnly("not json"))).toBeNull();
    expect(splitFrame(headOnly("null"))).toBeNull();
    expect(splitFrame(headOnly("[1,2]"))).toBeNull();
    expect(splitFrame(headOnly("42"))).toBeNull();
    expect(splitFrame(headOnly('"clip"'))).toBeNull();
    expect(splitFrame(headOnly("true"))).toBeNull();
    // Bytes that aren't UTF-8 (a lone continuation byte) inside a JSON string.
    const bad = new Uint8Array([0x7b, 0x22, 0x74, 0x22, 0x3a, 0x22, 0x80, 0x22, 0x7d]); // {"t":"\x80"}
    expect(splitFrame(rawFrame(bad.byteLength, bad))).toBeNull();
  });

  it("leave whatever follows the head as the body, untouched", () => {
    const body = new Uint8Array([0, 0, 0, 4, 123, 125, 255, 1]); // looks like a frame itself
    const parts = splitFrame(rawFrame(2, utf8("{}"), body))!;
    expect([...parts.body]).toEqual([...body]);
  });
});

describe("base64", () => {
  it("takes only non-empty, well-formed base64 up to a length", () => {
    expect(isBase64("QUJD", 4)).toBe(true);
    expect(isBase64("QUI=", 4)).toBe(true);
    expect(isBase64("QQ==", 4)).toBe(true);
    expect(isBase64("a+/9", 4)).toBe(true);
    expect(isBase64("QUJD", 3)).toBe(false); // too long
    expect(isBase64("", 10)).toBe(false);
    expect(isBase64("QUJ", 10)).toBe(false); // not a multiple of 4
    expect(isBase64("Q===", 10)).toBe(false);
    expect(isBase64("QU=D", 10)).toBe(false);
    expect(isBase64("QUJD\n", 10)).toBe(false);
    expect(isBase64("QU-_", 10)).toBe(false); // base64url isn't base64
    expect(isBase64(1234, 10)).toBe(false);
    expect(isBase64(null, 10)).toBe(false);
    expect(isBase64(["QUJD"], 10)).toBe(false);
  });
});

describe("a clip message", () => {
  const clip = (head: object, body: Uint8Array = pattern(40)) => parseClipFrame(joinFrame(head, body));

  it("is read with its meta, nonce, kind and body", () => {
    const op = clip({ t: "clip", nonce: "abc_DEF-123", meta: META, inline: false }, pattern(64))!;
    expect(op).toMatchObject({ t: "clip", meta: META, inline: false, nonce: "abc_DEF-123" });
    expect([...op.body]).toEqual([...pattern(64)]);
  });

  it("isn't one without the right type, a true/false inline, and base64 meta that fits", () => {
    expect(clip({ t: "edit", meta: META, inline: true })).toBeNull();
    expect(clip({ meta: META, inline: true })).toBeNull();
    expect(clip({ t: "clip", meta: META, inline: "true" })).toBeNull();
    expect(clip({ t: "clip", meta: META, inline: 1 })).toBeNull();
    expect(clip({ t: "clip", inline: true })).toBeNull();
    expect(clip({ t: "clip", meta: "", inline: true })).toBeNull();
    expect(clip({ t: "clip", meta: 42, inline: true })).toBeNull();
    expect(clip({ t: "clip", meta: b64(MAX_META_CHARS + 4), inline: true })).toBeNull();
    expect(clip({ t: "clip", meta: b64(MAX_META_CHARS), inline: true })).not.toBeNull();
    expect(parseClipFrame(new ArrayBuffer(3))).toBeNull();
    expect(parseClipFrame(headOnly("[]"))).toBeNull();
  });

  it("drops a nonce that isn't one, rather than refusing the clip", () => {
    for (const nonce of ["short", "x".repeat(41), "has space", "dot.dot.dot", 12345678, null, { a: 1 }])
      expect(clip({ t: "clip", nonce, meta: META, inline: true })!.nonce).toBeUndefined();
    expect(clip({ t: "clip", nonce: "x".repeat(8), meta: META, inline: true })!.nonce).toBe("x".repeat(8));
    expect(clip({ t: "clip", nonce: "x".repeat(40), meta: META, inline: true })!.nonce).toBe("x".repeat(40));
    // A refusal carries the nonce only when it could be read.
    expect(thrown(() => clip({ t: "clip", nonce: "bad!", meta: META, inline: true }, pattern(5)))).toMatchObject({ message: "That clip is empty.", nonce: undefined });
  });

  it("needs at least an IV and a tag (28 bytes) of body", () => {
    expect(thrown(() => clip({ t: "clip", meta: META, inline: true }, new Uint8Array(0)))!.message).toBe("That clip is empty.");
    expect(thrown(() => clip({ t: "clip", meta: META, inline: false }, pattern(27)))!.message).toBe("That clip is empty.");
    expect(clip({ t: "clip", meta: META, inline: true }, pattern(28))!.body.byteLength).toBe(28);
  });

  it("holds text and pictures to 1 MiB and files to 20 MiB, exactly", () => {
    expect(clip({ t: "clip", meta: META, inline: true }, new Uint8Array(MAX_INLINE_BYTES))!.body.byteLength).toBe(MAX_INLINE_BYTES);
    expect(thrown(() => clip({ t: "clip", nonce: "big-0001", meta: META, inline: true }, new Uint8Array(MAX_INLINE_BYTES + 1)))).toMatchObject({
      message: "That's too big to send.",
      nonce: "big-0001",
    });
    expect(clip({ t: "clip", meta: META, inline: false }, new Uint8Array(MAX_FILE_BYTES))!.body.byteLength).toBe(MAX_FILE_BYTES);
    expect(thrown(() => clip({ t: "clip", meta: META, inline: false }, new Uint8Array(MAX_FILE_BYTES + 1)))!.message).toBe("Files can be up to 20 MB.");
    expect(MAX_FILE_BYTES).toBeLessThan(32 * 1024 * 1024); // what a room can be sent in one message
    expect(CHUNK_BYTES).toBeLessThan(8_000_000); // what a row can hold
  });
});

describe("an edit message", () => {
  const edit = (head: object, body?: Uint8Array) => parseEditFrame(joinFrame(head, body));

  it("is read with its clip's id, a new meta, and a new body or none", () => {
    expect(edit({ t: "edit", id: 9, meta: META })).toEqual({ t: "edit", id: 9, meta: META, body: null });
    expect([...edit({ t: "edit", id: 9, meta: META }, pattern(30))!.body!]).toEqual([...pattern(30)]);
    expect(edit({ t: "edit", id: Number.MAX_SAFE_INTEGER, meta: META })!.id).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("isn't one without a positive whole id and base64 meta", () => {
    for (const id of [0, -1, 1.5, "4", null, Number.MAX_SAFE_INTEGER + 1, undefined]) expect(edit({ t: "edit", id, meta: META })).toBeNull();
    expect(edit({ t: "edit", id: 1, meta: "" })).toBeNull();
    expect(edit({ t: "edit", id: 1, meta: b64(MAX_META_CHARS + 4) })).toBeNull();
    expect(edit({ t: "delete", id: 1, meta: META })).toBeNull();
    expect(parseEditFrame(new ArrayBuffer(2))).toBeNull();
    expect(parseEditFrame(headOnly("nope"))).toBeNull();
  });

  it("refuses a new body that's too small or too big, with no nonce to give", () => {
    expect(thrown(() => edit({ t: "edit", id: 1, meta: META }, pattern(27)))).toMatchObject({ message: "That clip is empty.", nonce: undefined });
    expect(edit({ t: "edit", id: 1, meta: META }, pattern(28))!.body!.byteLength).toBe(28);
    expect(edit({ t: "edit", id: 1, meta: META }, new Uint8Array(MAX_INLINE_BYTES))!.body!.byteLength).toBe(MAX_INLINE_BYTES);
    expect(thrown(() => edit({ t: "edit", id: 1, meta: META }, new Uint8Array(MAX_INLINE_BYTES + 1)))!.message).toBe("That's too big to send.");
  });
});

describe("a JSON message", () => {
  const op = (m: unknown) => parseOp(JSON.stringify(m));

  it("is read as a delete, a clear, a name or a title, ignoring anything else in it", () => {
    expect(op({ t: "delete", id: 7, extra: true })).toEqual({ t: "delete", id: 7 });
    expect(op({ t: "clear", ids: [1, 2] })).toEqual({ t: "clear" });
    expect(op({ t: "name", name: "QUJD", admin: true })).toEqual({ t: "name", name: "QUJD" });
    expect(op({ t: "title", title: "QUJD" })).toEqual({ t: "title", title: "QUJD" });
  });

  it("isn't anything when it isn't a JSON object", () => {
    for (const s of ["", "nope", "{", "null", "42", '"clear"', "true", "[]", '[{"t":"clear"}]']) expect(parseOp(s)).toBeNull();
  });

  it("isn't anything with an unknown or missing type", () => {
    for (const m of [{}, { t: "ping2" }, { t: "clip", meta: META, inline: true }, { t: "edit", id: 1, meta: META }, { t: "CLEAR" }, { t: ["clear"] }, { type: "clear" }])
      expect(op(m)).toBeNull();
  });

  it("isn't anything when it's longer than a JSON message may be", () => {
    const pad = (n: number) => `{"t":"clear"${" ".repeat(n - 13)}}`;
    expect(pad(MAX_JSON_FRAME).length).toBe(MAX_JSON_FRAME);
    expect(parseOp(pad(MAX_JSON_FRAME))).toEqual({ t: "clear" });
    expect(parseOp(pad(MAX_JSON_FRAME + 1))).toBeNull();
  });

  it("deletes only by a positive whole id", () => {
    for (const id of [0, -3, 2.5, "3", null, Number.MAX_SAFE_INTEGER + 1, undefined]) expect(op({ t: "delete", id })).toBeNull();
    expect(op({ t: "delete", id: Number.MAX_SAFE_INTEGER })).toEqual({ t: "delete", id: Number.MAX_SAFE_INTEGER });
  });

  it("takes a name only as base64 that fits, never empty", () => {
    expect(op({ t: "name", name: b64(MAX_NAME_CHARS) })).toEqual({ t: "name", name: b64(MAX_NAME_CHARS) });
    expect(op({ t: "name", name: b64(MAX_NAME_CHARS + 4) })).toBeNull();
    expect(op({ t: "name", name: "" })).toBeNull();
    expect(op({ t: "name" })).toBeNull();
    expect(op({ t: "name", name: 5 })).toBeNull();
  });

  it("takes a title as base64 that fits, or empty for none", () => {
    expect(op({ t: "title", title: b64(MAX_ROOM_TITLE_CHARS) })).toEqual({ t: "title", title: b64(MAX_ROOM_TITLE_CHARS) });
    expect(op({ t: "title", title: b64(MAX_ROOM_TITLE_CHARS + 4) })).toBeNull();
    expect(op({ t: "title", title: "" })).toEqual({ t: "title", title: "" });
    expect(op({ t: "title" })).toBeNull();
    expect(op({ t: "title", title: null })).toBeNull();
    expect(op({ t: "title", title: "Family room" })).toBeNull(); // plaintext
  });
});

describe("what a refused message was about", () => {
  it("names the kind of a JSON message", () => {
    for (const t of ["clip", "edit", "title", "name", "delete", "clear", "got"]) expect(about(JSON.stringify({ t })).for).toBe(t);
    expect(about('{"t":"ping"}')).toEqual({});
    expect(about('{"t":"text","text":"hi"}')).toEqual({});
    expect(about("not json at all")).toEqual({});
    expect(about("")).toEqual({});
  });

  it("gives an edit's clip id, and only an edit's", () => {
    expect(about('{"t":"edit","id":42,"meta":"QUJD"}')).toEqual({ for: "edit", id: 42 });
    expect(about('{"t":"edit","meta":"QUJD","id":42}')).toEqual({ for: "edit", id: 42 }); // last, before the }
    expect(about('{"t":"delete","id":42}')).toEqual({ for: "delete" });
    expect(about('{"t":"edit","id":0}')).toEqual({ for: "edit" });
    expect(about('{"t":"edit","id":-4}')).toEqual({ for: "edit" });
    expect(about('{"t":"edit","id":4.5}')).toEqual({ for: "edit" });
    expect(about('{"t":"edit","id":"4"}')).toEqual({ for: "edit" });
    expect(about('{"t":"edit","id":1234567890123456}')).toEqual({ for: "edit" }); // 16 digits: not a clip id
    expect(about('{"t":"edit","id":123456789012345}')).toEqual({ for: "edit", id: 123456789012345 });
  });

  it("gives a nonce that's well-formed, and not one that isn't", () => {
    expect(about('{"t":"clip","nonce":"abc_DEF-12"}')).toEqual({ for: "clip", nonce: "abc_DEF-12" });
    expect(about('{"t":"clip","nonce":"short"}')).toEqual({ for: "clip" });
    expect(about('{"t":"clip","nonce":"has a space in it"}')).toEqual({ for: "clip" });
    expect(about(`{"t":"clip","nonce":"${"n".repeat(41)}"}`)).toEqual({ for: "clip" });
  });

  it("looks only near the start of a text message, not in what follows", () => {
    // A name whose (here, plaintext) value happens to look like a tag.
    const tail = '"t":"delete","nonce":"looks-like-one"';
    expect(about(`{"t":"name","name":"${"A".repeat(250)}${tail}"}`)).toEqual({ for: "name" });
    expect(about(`{"pad":"${"A".repeat(200)}","t":"clear"}`)).toEqual({});
  });

  it("reads a binary message's head, not its body", () => {
    expect(about(joinFrame({ t: "clip", nonce: "file-0001", meta: META, inline: false }, pattern(5000)))).toEqual({ for: "clip", nonce: "file-0001" });
    expect(about(joinFrame({ t: "edit", id: 77, meta: META }, pattern(5000)))).toEqual({ for: "edit", id: 77 });
    // A body that looks like a tag, past the first 300 bytes: not read.
    const sneaky = utf8('"t":"clear","nonce":"from-the-body"'.padStart(400, " "));
    expect(about(joinFrame({ x: 1 }, sneaky))).toEqual({});
    expect(about(new ArrayBuffer(0))).toEqual({});
    expect(about(new Uint8Array([0xff, 0xfe, 0x00]).buffer)).toEqual({});
  });
});
