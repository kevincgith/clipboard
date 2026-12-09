// What a room does with each message a device sends, especially the ones it
// shouldn't: malformed, hostile, or the wrong shape. Each is answered with an
// error saying what it was about, changes nothing, and leaves the socket open.

import { describe, expect, it } from "vitest";
import { joinFrame, MAX_INLINE_BYTES } from "../src/model";
import { type Client, connect, createRoom, inRoom, META, type Msg, pattern, serverSocket } from "./helpers";

const NOT_UNDERSTOOD = "That message wasn't understood. Reload the page.";

// Two devices in a room, with one clip in it.
async function twoDevices() {
  const id = await createRoom();
  const a = await connect(id);
  const b = await connect(id);
  await a.synced();
  await b.synced();
  a.clip(pattern(100), { nonce: "first-0001" });
  const clip = (await b.next("clip")).clip!;
  await a.next("clip");
  await a.next("usage");
  await b.next("usage");
  return { id, a, b, clip };
}

// Sent by `a`: the error it's answered with; and nothing reaches `b`, nor
// changes in the room.
async function refused(id: string, a: Client, b: Client, send: () => void): Promise<Msg> {
  b.inbox = [];
  send();
  const error = await a.next("error");
  a.send({ t: "ping" });
  await a.next("pong");
  expect(b.inbox.filter((m) => m.t !== "peers")).toEqual([]);
  expect(a.closed).toBeNull();
  const clips = await (await connect(id)).synced();
  expect(clips.map((m) => [m.clip!.meta, m.clip!.size])).toEqual([[META, 100]]);
  return error;
}

// A frame from a length and bytes, the length free to lie.
function raw(len: number, bytes: Uint8Array): ArrayBuffer {
  const out = new Uint8Array(4 + bytes.byteLength);
  new DataView(out.buffer).setUint32(0, len);
  out.set(bytes, 4);
  return out.buffer;
}

describe("text messages that aren't understood", () => {
  const cases: [string, string, string | undefined][] = [
    ["not JSON", "hello", undefined],
    ["half a JSON object", '{"t":"clear"', "clear"],
    ["JSON null", "null", undefined],
    ["a JSON array", '[{"t":"clear"}]', "clear"],
    ["a JSON string", '"clear"', undefined],
    ["a JSON number", "7", undefined],
    ["an unknown type", '{"t":"shutdown"}', undefined],
    ["no type", '{"id":3}', undefined],
    ["a delete with a string id", '{"t":"delete","id":"3"}', "delete"],
    ["a delete of clip 0", '{"t":"delete","id":0}', "delete"],
    ["a plaintext name", '{"t":"name","name":"Kevin\'s Mac"}', "name"],
    ["a name that's too long", JSON.stringify({ t: "name", name: "QUJD".repeat(65) }), "name"],
    ["a clip sent as text", JSON.stringify({ t: "clip", nonce: "text-clip-1", meta: META, inline: true }), "clip"],
    ["an edit sent as text", JSON.stringify({ t: "edit", id: 1, meta: META }), "edit"],
    ["a message over 1 KB", JSON.stringify({ t: "clear", pad: "x".repeat(1100) }), "clear"],
  ];
  for (const [what, frame, kind] of cases)
    it(`answers ${what} with an error${kind ? ` for "${kind}"` : ""}`, async () => {
      const { id, a, b } = await twoDevices();
      const error = await refused(id, a, b, () => a.ws.send(frame));
      expect(error.message).toBe(NOT_UNDERSTOOD);
      expect(error.for).toBe(kind);
    });

  it("gives back the nonce of a clip it couldn't read, so the page stops waiting for it", async () => {
    const { id, a, b } = await twoDevices();
    const error = await refused(id, a, b, () => a.ws.send(JSON.stringify({ t: "clip", nonce: "text-clip-2", meta: META, inline: true })));
    expect(error).toEqual({ t: "error", message: NOT_UNDERSTOOD, for: "clip", nonce: "text-clip-2" });
  });
});

describe("binary messages that aren't understood", () => {
  const cases: [string, () => ArrayBuffer, Partial<Msg>][] = [
    ["an empty frame", () => new ArrayBuffer(0), {}],
    ["three bytes", () => new Uint8Array([0, 0, 0]).buffer, {}],
    ["a length past the end", () => raw(500, new TextEncoder().encode('{"t":"clip"}')), { for: "clip" }],
    ["a head that isn't JSON", () => raw(5, new TextEncoder().encode("hello")), {}],
    ["a head that's an array", () => raw(2, new TextEncoder().encode("[]")), {}],
    ["a delete as binary", () => joinFrame({ t: "delete", id: 1 }), { for: "delete" }],
    ["a clip with plaintext meta", () => joinFrame({ t: "clip", nonce: "plain-0001", meta: "a cat.png", inline: true }, pattern(50)), { for: "clip", nonce: "plain-0001" }],
    ["a clip without inline", () => joinFrame({ t: "clip", nonce: "noinl-0001", meta: META }, pattern(50)), { for: "clip", nonce: "noinl-0001" }],
    ["an edit of clip 0", () => joinFrame({ t: "edit", id: 0, meta: META }), { for: "edit" }],
    ["an edit with a string id", () => joinFrame({ t: "edit", id: "1", meta: META }), { for: "edit" }],
  ];
  for (const [what, frame, tags] of cases)
    it(`answers ${what} with an error`, async () => {
      const { id, a, b } = await twoDevices();
      const error = await refused(id, a, b, () => a.ws.send(frame()));
      expect(error).toEqual({ t: "error", message: NOT_UNDERSTOOD, ...tags });
    });
});

describe("messages refused for their size", () => {
  it("refuses an empty edit body, saying which clip", async () => {
    const { id, a, b, clip } = await twoDevices();
    const error = await refused(id, a, b, () => a.edit(clip.id, META, pattern(10)));
    expect(error).toEqual({ t: "error", message: "That clip is empty.", for: "edit", id: clip.id });
  });

  it("refuses text or a picture over 1 MiB, with its nonce", async () => {
    const { id, a, b } = await twoDevices();
    const error = await refused(id, a, b, () => a.clip(new Uint8Array(MAX_INLINE_BYTES + 1), { nonce: "huge-0001" }));
    expect(error).toEqual({ t: "error", message: "That's too big to send.", for: "clip", nonce: "huge-0001" });
  });

  it("refuses an edit body over 1 MiB", async () => {
    const { id, a, b, clip } = await twoDevices();
    const error = await refused(id, a, b, () => a.edit(clip.id, META, new Uint8Array(MAX_INLINE_BYTES + 1)));
    expect(error).toEqual({ t: "error", message: "That's too big to send.", for: "edit", id: clip.id });
  });
});

describe("messages that change nothing", () => {
  it("deletes a clip that isn't there without telling anyone it went", async () => {
    const { a, b } = await twoDevices();
    a.send({ t: "delete", id: 99999 });
    expect((await b.next("usage")).bytes).toBeGreaterThan(100);
    a.send({ t: "ping" });
    await a.next("pong");
    expect(b.inbox.some((m) => m.t === "deleted")).toBe(false);
  });

  it("clears an empty room, and everyone is told", async () => {
    const id = await createRoom();
    const a = await connect(id);
    const b = await connect(id);
    await a.synced();
    await b.synced();
    a.send({ t: "clear" });
    await b.next("cleared");
    expect((await b.next("usage")).bytes).toBe(0);
  });
});

describe("what the room does with a message itself", () => {
  it("answers a heartbeat that reaches it (not the runtime) with a pong, without using the rate", async () => {
    const id = await createRoom();
    const a = await connect(id);
    await a.synced();
    const tokens = await inRoom(id, async (room, state) => {
      const s = serverSocket(state, a);
      const before = (s.deserializeAttachment() as { tokens: number }).tokens;
      await room.webSocketMessage(s, '{"t":"ping"}');
      return [before, (s.deserializeAttachment() as { tokens: number }).tokens];
    });
    await a.next("pong");
    expect(tokens[1]).toBe(tokens[0]);
  });

  it("doesn't dress up an unexpected failure as a refusal", async () => {
    const id = await createRoom();
    const a = await connect(id);
    await a.synced();
    // Something the runtime never sends (neither text nor bytes): the
    // parser's own TypeError comes out, rather than an error to the page.
    const failure = await inRoom(id, (room, state) =>
      room.webSocketMessage(serverSocket(state, a), 42 as unknown as ArrayBuffer).then(
        () => null,
        (e: unknown) => e,
      ),
    );
    expect(failure).toBeInstanceOf(TypeError);
    a.send({ t: "ping" });
    await a.next("pong");
    expect(a.inbox.some((m) => m.t === "error")).toBe(false);
  });

  it("tags a clip refused for going too fast with its nonce", async () => {
    const id = await createRoom();
    const a = await connect(id);
    await a.synced();
    await inRoom(id, (_, state) => {
      const s = serverSocket(state, a);
      s.serializeAttachment({ ...(s.deserializeAttachment() as object), tokens: 0, at: Date.now() });
    });
    a.clip(pattern(100), { nonce: "fast-0001" });
    expect(await a.next("error")).toEqual({ t: "error", message: "Slow down a little.", for: "clip", nonce: "fast-0001" });
  });
});
