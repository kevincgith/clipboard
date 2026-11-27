// The Worker's front door. It answers these and hands the rest to the room's
// Durable Object:
//
//   POST /rooms             make a room; answers 201 {"code": "3AC9XK"}
//   GET  /rooms/:code       {code, devices, full}, or 404
//   GET  /rooms/:code/ws    the room's WebSocket (Upgrade: websocket)
//   GET  /rooms/:code/files/:id   a file clip's bytes, as a download
//   GET  /health            "ok"
//
// Only the pages in ALLOWED_ORIGINS, and localhost, may use the room routes.

import { CODE_ALPHABET, CODE_LENGTH } from "./model";
import { Budget } from "./budget";
import { Room } from "./room";

export { Budget, Room };

export interface Env {
  ROOMS: DurableObjectNamespace<Room>;
  BUDGET: DurableObjectNamespace<Budget>;
  ALLOWED_ORIGINS: string;
  CREATE_LIMIT?: RateLimit;
  OPEN_LIMIT?: RateLimit;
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

// Codes in any case, with spaces or dashes tolerated; null if it can't be one.
export function normalizeCode(s: string): string | null {
  const code = s.toUpperCase().replace(/[\s-]/g, "");
  return code.length === CODE_LENGTH && [...code].every((c) => CODE_ALPHABET.includes(c)) ? code : null;
}

// Uniform over the alphabet: bytes past the last whole multiple are skipped.
export function randomCode(): string {
  const n = CODE_ALPHABET.length;
  const limit = 256 - (256 % n);
  let code = "";
  while (code.length < CODE_LENGTH) {
    for (const b of crypto.getRandomValues(new Uint8Array(16))) {
      if (b < limit && code.length < CODE_LENGTH) code += CODE_ALPHABET[b % n];
    }
  }
  return code;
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
        return new Response(null, { status: 204, headers: { ...h, "Access-Control-Allow-Methods": "POST", "Access-Control-Max-Age": "86400" } });
      if (request.method !== "POST") return json({ error: "method not allowed" }, 405, { Allow: "POST", ...h });
      if (!(await within(env.CREATE_LIMIT, request))) return json({ error: "Too many rooms made - try again in a minute." }, 429, { "Retry-After": "60", ...h });
      for (let i = 0; i < 5; i++) {
        const code = randomCode();
        if (await env.ROOMS.getByName(code).create(code)) return json({ code }, 201, h);
      }
      return json({ error: "no free code, try again" }, 503, h);
    }

    const info = url.pathname.match(/^\/rooms\/([^/]+)$/);
    if (info) {
      if (!isAllowedOrigin(origin, env.ALLOWED_ORIGINS)) return json({ error: "origin not allowed" }, 403);
      const h = cors(origin!);
      if (request.method !== "GET") return json({ error: "method not allowed" }, 405, { Allow: "GET", ...h });
      if (!(await within(env.OPEN_LIMIT, request))) return json({ error: "Too many tries - wait a minute." }, 429, { "Retry-After": "60", ...h });
      const code = normalizeCode(info[1]);
      const room = code ? await env.ROOMS.getByName(code).info() : null;
      return room ? json(room, 200, h) : json({ error: "no such room" }, 404, h);
    }

    const ws = url.pathname.match(/^\/rooms\/([^/]+)\/ws$/);
    if (ws) {
      if (!isAllowedOrigin(origin, env.ALLOWED_ORIGINS)) return new Response("origin not allowed", { status: 403 });
      if (request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
        return new Response("expected a WebSocket upgrade", { status: 426, headers: { Upgrade: "websocket" } });
      if (!(await within(env.OPEN_LIMIT, request))) return new Response("too many tries - wait a minute", { status: 429 });
      const code = normalizeCode(ws[1]);
      if (!code) return new Response("no such room", { status: 404 });
      return env.ROOMS.getByName(code).fetch(request);
    }

    const file = url.pathname.match(/^\/rooms\/([^/]+)\/files\/(\d{1,15})$/);
    if (file) {
      if (!isAllowedOrigin(origin, env.ALLOWED_ORIGINS)) return json({ error: "origin not allowed" }, 403);
      const h = cors(origin!);
      if (request.method !== "GET") return json({ error: "method not allowed" }, 405, { Allow: "GET", ...h });
      if (!(await within(env.OPEN_LIMIT, request))) return json({ error: "Too many tries - wait a minute." }, 429, { "Retry-After": "60", ...h });
      const code = normalizeCode(file[1]);
      if (!code) return json({ error: "no such room" }, 404, h);
      const res = await env.ROOMS.getByName(code).fetch(new Request(`https://room/files/${file[2]}`));
      const out = new Response(res.body, res);
      for (const [k, v] of Object.entries(h)) out.headers.set(k, v);
      out.headers.set("Access-Control-Expose-Headers", "Content-Length, Content-Disposition");
      return out;
    }

    return new Response("not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
