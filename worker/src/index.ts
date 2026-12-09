// Clipboard. Copyright (C) 2026 Kevin Chan. https://github.com/kevincgith/clipboard
// Licensed under the GNU AGPL-3.0 only (see LICENSE), with an added term under its
// section 7(b): copies must keep the visible "Made by Kevin Chan" credit (see NOTICE).

// The Worker's front door. It answers these and hands the rest to the room's
// Durable Object:
//
//   POST /rooms             make a room; body {"id": "<32 hex>"}; answers 201, or 409 if the id is taken
//   GET  /rooms/:id         {code, devices, full}, or 404
//   GET  /rooms/:id/ws      the room's WebSocket (Upgrade: websocket)
//   GET  /rooms/:id/files/:clip   a file clip's (encrypted) bytes
//
// A room's id is derived from its code in the browser (see model.ts); the
// code itself, the key, never comes here.
//   GET  /health            "ok"
//
// Only the pages in ALLOWED_ORIGINS, and localhost, may use the room routes.

import { ID_RE } from "./model";
import { Budget } from "./budget";
import { Room } from "./room";

export { Budget, Room };

export interface Env {
  ROOMS: DurableObjectNamespace<Room>;
  BUDGET: DurableObjectNamespace<Budget>;
  ALLOWED_ORIGINS: string;
  CREATE_LIMIT?: RateLimit;
  OPEN_LIMIT?: RateLimit;
  DOWNLOAD_LIMIT?: RateLimit;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function isAllowedOrigin(origin: string | null, allowed: string): boolean {
  if (!origin) return false;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.origin !== origin) return false;
  if ((url.protocol === "http:" || url.protocol === "https:") && LOCAL_HOSTS.has(url.hostname)) return true;
  return allowed
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .includes(origin);
}

// A room id, or null if it can't be one.
export const roomId = (s: unknown): string | null => (typeof s === "string" && ID_RE.test(s) ? s : null);

// A small body as text, or null if it's over `max` bytes: found out without
// reading any more of it than that.
async function readBody(request: Request, max: number): Promise<string | null> {
  if (Number(request.headers.get("Content-Length")) > max) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const bytes = new Uint8Array(max);
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > max) {
      await reader.cancel();
      return null;
    }
    bytes.set(value, size);
    size += value.byteLength;
  }
  return new TextDecoder().decode(bytes.subarray(0, size));
}

// Whether this address is within `limiter`'s rate (a request with no address
// - a test, local development - isn't counted).
async function within(limiter: RateLimit | undefined, request: Request): Promise<boolean> {
  const ip = request.headers.get("CF-Connecting-IP");
  if (!limiter || !ip) return true;
  try {
    return (await limiter.limit({ key: ip })).success;
  } catch {
    return true;
  }
}

const cors = (origin: string) => ({ "Access-Control-Allow-Origin": origin, Vary: "Origin" });
const json = (body: unknown, status: number, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers } });

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");

    if (url.pathname === "/health") return new Response("ok");

    if (url.pathname === "/rooms") {
      if (!isAllowedOrigin(origin, env.ALLOWED_ORIGINS)) return json({ error: "origin not allowed" }, 403);
      const h = cors(origin!);
      if (request.method === "OPTIONS")
        return new Response(null, { status: 204, headers: { ...h, "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Max-Age": "86400" } });
      if (request.method !== "POST") return json({ error: "method not allowed" }, 405, { Allow: "POST", ...h });
      if (!(await within(env.CREATE_LIMIT, request))) return json({ error: "Too many rooms made - try again in a minute." }, 429, { "Retry-After": "60", ...h });
      let id: string | null = null;
      try {
        const text = await readBody(request, 256);
        id = text ? roomId(JSON.parse(text).id) : null;
      } catch {
        // not JSON
      }
      if (!id) return json({ error: "bad room id" }, 400, h);
      // A day's worth of rooms per address (each takes space, even empty).
      if (!(await env.BUDGET.getByName("all").allowRoom(request.headers.get("CF-Connecting-IP") ?? "")))
        return json({ error: "Too many rooms made from this network today. Try again tomorrow, or use one you have." }, 429, { "Retry-After": "3600", ...h });
      return (await env.ROOMS.getByName(id).create(id)) ? json({ ok: true }, 201, h) : json({ error: "taken" }, 409, h);
    }

    const info = url.pathname.match(/^\/rooms\/([^/]+)$/);
    if (info) {
      if (!isAllowedOrigin(origin, env.ALLOWED_ORIGINS)) return json({ error: "origin not allowed" }, 403);
      const h = cors(origin!);
      if (request.method !== "GET") return json({ error: "method not allowed" }, 405, { Allow: "GET", ...h });
      if (!(await within(env.OPEN_LIMIT, request))) return json({ error: "Too many tries - wait a minute." }, 429, { "Retry-After": "60", ...h });
      const id = roomId(info[1]);
      const room = id ? await env.ROOMS.getByName(id).info() : null;
      return room ? json(room, 200, h) : json({ error: "no such room" }, 404, h);
    }

    const ws = url.pathname.match(/^\/rooms\/([^/]+)\/ws$/);
    if (ws) {
      if (!isAllowedOrigin(origin, env.ALLOWED_ORIGINS)) return new Response("origin not allowed", { status: 403 });
      if (request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
        return new Response("expected a WebSocket upgrade", { status: 426, headers: { Upgrade: "websocket" } });
      if (!(await within(env.OPEN_LIMIT, request))) return new Response("too many tries - wait a minute", { status: 429 });
      const id = roomId(ws[1]);
      if (!id) return new Response("no such room", { status: 404 });
      return env.ROOMS.getByName(id).fetch(request);
    }

    const file = url.pathname.match(/^\/rooms\/([^/]+)\/files\/(\d{1,15})$/);
    if (file) {
      if (!isAllowedOrigin(origin, env.ALLOWED_ORIGINS)) return json({ error: "origin not allowed" }, 403);
      const h = cors(origin!);
      if (request.method !== "GET") return json({ error: "method not allowed" }, 405, { Allow: "GET", ...h });
      // Downloads have their own limit, so an export of many files doesn't
      // stop devices on the same network opening rooms.
      if (!(await within(env.DOWNLOAD_LIMIT, request))) return json({ error: "Too many downloads - wait a minute." }, 429, { "Retry-After": "60", ...h });
      const id = roomId(file[1]);
      if (!id) return json({ error: "no such room" }, 404, h);
      const res = await env.ROOMS.getByName(id).fetch(new Request(`https://room/files/${file[2]}`));
      const out = new Response(res.body, res);
      for (const [k, v] of Object.entries(h)) out.headers.set(k, v);
      out.headers.set("Access-Control-Expose-Headers", "Content-Length, Content-Disposition");
      return out;
    }

    return new Response("not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
