// Devices (one browser context each) in Clipboard's rooms, and what they send.
//
// Every connection a device makes to the room server goes through the test:
// its WebSocket is routed (so each frame, both ways, is kept, and the test can
// drop the line or hold it down), and its HTTP requests to the server pass the
// rate gate. Every request the page makes, to any host, is kept too, so a test
// can check that nothing readable ever left the browser.
import { expect, type Browser, type BrowserContext, type BrowserContextOptions, type Locator, type Page, type WebSocketRoute } from "@playwright/test";
import { pass } from "./gate";

/** Long enough for the gate to wait out the server's minute. */
export const LIVE_MS = 120_000;

// ---------- what must never reach the server ----------
// Everything typed or attached in a test (text, titles, file names and
// contents, device names, room names) and every room code. Short strings are
// left out: by chance they can turn up in base64 ciphertext.
const plaintexts = new Set<string>();
export function remember(...items: (string | Buffer)[]) {
  for (const s of items) {
    const t = Buffer.isBuffer(s) ? s.toString("utf8") : s;
    if (t.length >= 8) plaintexts.add(t);
  }
}
export const remembered = () => [...plaintexts];

type Sent = { what: string; data: string | Buffer };

// The ways `p` could show up if it were sent readable: as it is, as JSON
// would escape it, URL-encoded, and in base64 (at each of the three places a
// base64 encoding can start).
function forms(p: string): string[] {
  const out = new Set([p, JSON.stringify(p).slice(1, -1), encodeURIComponent(p), encodeURIComponent(p).replace(/%20/g, "+")]);
  const bytes = Buffer.from(p, "utf8");
  for (let lead = 0; lead < 3; lead++) {
    const b = Buffer.concat([Buffer.alloc(lead), bytes]).toString("base64");
    const start = Math.ceil((lead * 4) / 3), end = Math.floor(((lead + bytes.length) * 4) / 3);
    if (end - start >= 8) out.add(b.slice(start, end));
  }
  return [...out];
}

/** Each plaintext found in what was sent, and where (none, if all is well). */
export function readableIn(sent: Sent[], texts = remembered()): string[] {
  const found: string[] = [];
  const needles = texts.map((t) => ({ t, forms: forms(t) }));
  for (const s of sent) {
    const hay = typeof s.data === "string" ? [s.data] : [s.data.toString("latin1"), s.data.toString("utf8")];
    for (const { t, forms } of needles)
      if (forms.some((f) => hay.some((h) => h.includes(f)))) found.push(`${JSON.stringify(t.slice(0, 40))} in ${s.what}`);
  }
  return found;
}

// ---------- a device ----------
export type DeviceOptions = {
  /** This device's own name (kept as if chosen), or null to leave it to the page's guess. */
  name?: string | null;
  contextOptions?: BrowserContextOptions;
};

type Link = { page: WebSocketRoute; server: WebSocketRoute; late?: Buffer | "sent"; dead?: boolean };
const isClipFrame = (m: string | Buffer) => {
  if (typeof m === "string" || m.length < 4) return false;
  const len = m.readUInt32BE(0);
  try {
    return JSON.parse(m.toString("utf8", 4, 4 + len)).t === "clip";
  } catch {
    return false;
  }
};
const closeCode = (c: number | undefined) => (c === 1000 || (c !== undefined && c >= 3000 && c <= 4999) ? c : 1000);

export class Device {
  /** WebSocket frames: "up" from the page, "down" from the server. */
  readonly frames: { dir: "up" | "down"; data: string | Buffer }[] = [];
  /** Every HTTP request the page made, to any host. */
  readonly requests: { url: string; method: string; headers: Record<string, string>; body: Buffer | null }[] = [];
  /** Connections opened to rooms (a count; each passed the gate). */
  connections = 0;
  private links = new Set<Link>();
  private held: (() => void)[] | null = null;
  private dropAfterClip = false;
  private late: Link | null = null;

  private constructor(readonly context: BrowserContext, readonly page: Page, readonly name: string | null) {}

  static async open(browser: Browser, opts: DeviceOptions = {}): Promise<Device> {
    const name = opts.name === undefined ? null : opts.name;
    const context = await browser.newContext({ permissions: ["clipboard-read", "clipboard-write"], ...opts.contextOptions });
    if (name) {
      remember(name);
      // As if this device's name had been chosen already (so the room doesn't ask).
      await context.addInitScript((n) => {
        if (localStorage.getItem("clipboard.name") === null) localStorage.setItem("clipboard.name", JSON.stringify(n));
      }, name);
    }
    const page = await context.newPage();
    const d = new Device(context, page, name);
    await d.wire();
    return d;
  }

  private async wire() {
    this.context.on("request", (req) => {
      this.requests.push({ url: req.url(), method: req.method(), headers: req.headers(), body: req.postDataBuffer() });
    });
    // Making a room, and looking one up, pass the gate.
    await this.context.route(/^http:\/\/(localhost|127\.0\.0\.1):8788\/rooms(\/[0-9a-f]+)?$/, async (route) => {
      const m = route.request().method();
      if (m === "POST") await pass("create");
      else if (m === "GET") await pass("open");
      await route.continue();
    });
    await this.context.routeWebSocket(/:8788\/rooms\/[^/]+\/ws$/, async (ws) => {
      await pass("open");
      if (this.held) await new Promise<void>((go) => this.held!.push(go));
      this.connections++;
      const server = ws.connectToServer();
      const link = { page: ws, server };
      this.links.add(link);
      ws.onMessage((m) => {
        this.frames.push({ dir: "up", data: m });
        if (link.dead) return; // (lost: no signal)
        if (this.dropAfterClip && isClipFrame(m)) {
          // The line drops just as the clip goes: the page's side closes at
          // once, while the clip is still on its way to the room over the old
          // line, arriving only once the page is back on a new one.
          this.dropAfterClip = false;
          link.late = m as Buffer;
          this.late = link;
          this.links.delete(link);
          ws.close({ code: 4000, reason: "dropped by the test" }).catch(() => {});
          return;
        }
        server.send(m);
      });
      server.onMessage((m) => {
        if (!this.links.has(link)) {
          // (The old line of a clip that arrived late: closed once the room has it.)
          if (link.late === "sent" && typeof m !== "string") server.close({ code: 1000 }).catch(() => {});
          return;
        }
        if (link.dead) return;
        this.frames.push({ dir: "down", data: m });
        ws.send(m);
        const late = this.late;
        if (late && typeof m === "string" && JSON.parse(m).t === "synced") {
          this.late = null;
          late.server.send(late.late as Buffer);
          late.late = "sent";
        }
      });
      ws.onClose((code, reason) => {
        if (link.late) return; // its server side is kept open for the late clip
        this.links.delete(link);
        server.close({ code: closeCode(code), reason }).catch(() => {});
      });
      server.onClose((code, reason) => {
        this.links.delete(link);
        ws.close({ code: closeCode(code), reason }).catch(() => {});
      });
    });
  }

  private cut(link: Link) {
    this.links.delete(link);
    link.page.close({ code: 4000, reason: "dropped by the test" }).catch(() => {});
    link.server.close({ code: 1000 }).catch(() => {});
  }
  /** The server drops this device's connections. */
  dropConnections() {
    for (const l of [...this.links]) this.cut(l);
  }
  /** This device's connections go quiet without closing, as when the signal goes: nothing gets through either way. */
  silenceConnections() {
    for (const l of this.links) l.dead = true;
  }
  /** A message to the page as if from the room (to show what the room would say, without filling 500 MB). */
  fromRoom(msg: object) {
    for (const l of this.links) l.page.send(JSON.stringify(msg));
  }
  /** New connections wait (the server is unreachable) until `letConnect`. */
  holdConnections() {
    this.held ??= [];
  }
  letConnect() {
    const h = this.held ?? [];
    this.held = null;
    for (const go of h) go();
  }
  /** The line drops as the next clip goes: it reaches the room late, after the page is back (and has sent it again). */
  dropAfterNextClip() {
    this.dropAfterClip = true;
  }

  /** Everything this device sent to (or got from) the room server, and every request it made. */
  sent(): Sent[] {
    return [
      ...this.frames.map((f, i) => ({ what: `WebSocket frame ${i} (${f.dir})`, data: f.data })),
      ...this.requests.map((r) => ({
        what: `${r.method} ${r.url}`,
        data: [r.url, JSON.stringify(r.headers), r.body ? r.body.toString("latin1") : ""].join("\n"),
      })),
    ];
  }
  /** The page's own messages up the WebSocket, parsed: JSON, or a binary frame's head. */
  upMessages(): { t?: string; [k: string]: unknown }[] {
    return this.frames
      .filter((f) => f.dir === "up")
      .map((f) => {
        try {
          if (typeof f.data === "string") return JSON.parse(f.data);
          const len = f.data.readUInt32BE(0);
          return JSON.parse(f.data.toString("utf8", 4, 4 + len));
        } catch {
          return {};
        }
      });
  }

  async close() {
    await this.context.close().catch(() => {});
  }
}

export async function expectNothingReadableSent(...devices: Device[]) {
  const sent = devices.flatMap((d) => d.sent());
  expect(sent.length, "something was captured").toBeGreaterThan(0);
  expect(readableIn(sent), "plaintext that reached the server").toEqual([]);
}

// ---------- in the page ----------
export const statusText = (page: Page) => page.locator("#statusText");
export const live = (page: Page) => expect(statusText(page)).toHaveText("Live", { timeout: LIVE_MS });
export const toast = (page: Page) => page.getByRole("status");
export const askDialog = (page: Page) => page.locator("dialog#ask");
export const clips = (page: Page) => page.locator("#clips > article.clip:not([hidden])");
/** A clip's card, by any text on it. */
export const card = (page: Page, text: string | RegExp) => page.locator("#clips > article.clip").filter({ hasText: text });
export const codeOf = (page: Page) => new URL(page.url()).hash.match(/room=([0-9A-Z]{10})/)?.[1] ?? "";

/**
 * Taps `target` until `done` passes. When the machine is busy, a tap can come
 * to nothing now and then, and the test is about what the tap does, not
 * about the tap itself. Only for taps that are safe to repeat (Edit, not a
 * toggle).
 */
export async function tapUntil(target: Locator, done: () => Promise<void>, timeout = 30_000) {
  await expect(async () => {
    await target.tap({ timeout: 5_000 });
    await done();
  }).toPass({ timeout });
}

/** A new room, made on `d`; its code. */
export async function newRoom(d: Device): Promise<string> {
  await d.page.goto("/");
  await d.page.getByRole("button", { name: "New room" }).click();
  await expect(d.page).toHaveURL(/#room=[0-9A-Z]{10}/, { timeout: LIVE_MS });
  const code = codeOf(d.page);
  remember(code);
  await live(d.page);
  return code;
}
/** `d` opens the room `code` by its link. */
export async function enter(d: Device, code: string) {
  await d.page.goto(`/#room=${code}`);
  await expect(d.page.locator("#room")).toBeVisible({ timeout: LIVE_MS }); // (its lookup may wait at the gate)
  await live(d.page);
}

/** Clips shown that the room has (not still on their way). */
const inRoom = (page: Page) => page.locator("#clips > article.clip:not(.pending)");

/** Types `text` (and a title) and taps Send; waits until the room has it. */
export async function sendText(d: Device, text: string, opts: { title?: string; keys?: boolean } = {}) {
  remember(text);
  const { page } = d;
  const before = await inRoom(page).count();
  if (opts.title) {
    remember(opts.title);
    await page.getByLabel("Title for what you send next (optional)").fill(opts.title);
  }
  await page.getByLabel("Text to send").fill(text);
  if (opts.keys) await page.getByLabel("Text to send").press("ControlOrMeta+Enter");
  else await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(inRoom(page)).toHaveCount(before + 1, { timeout: 30_000 });
  await settled(page);
}
/** Nothing still on its way from this page (that has started on its way: see `sendText` and `attach`). */
export async function settled(page: Page) {
  await expect(page.locator("#clips > article.clip.pending")).toHaveCount(0, { timeout: 30_000 });
}

/**
 * Attaches files with the Attach button (each its own clip), and waits until
 * the room has them: `arrive` clips (one per file unless said otherwise).
 */
export async function attach(d: Device, files: { name: string; mimeType: string; buffer: Buffer }[], title?: string, arrive = files.length) {
  for (const f of files) remember(f.name, f.buffer.length < 64 * 1024 ? f.buffer : "");
  const before = await inRoom(d.page).count();
  if (title) {
    remember(title);
    await d.page.getByLabel("Title for what you send next (optional)").fill(title);
  }
  await d.page.getByLabel("Attach").setInputFiles(files);
  await expect(inRoom(d.page)).toHaveCount(before + arrive, { timeout: 30_000 });
  await settled(d.page);
}

/** Clear all, from `d`, and wait until every device shows an empty room. */
export async function clearRoom(d: Device, ...others: Device[]) {
  const { page } = d;
  await settled(page);
  const clear = page.getByRole("button", { name: "Clear all" });
  if (await clear.isEnabled()) {
    await clear.click();
    await askDialog(page).getByRole("button", { name: "Clear all" }).click();
  }
  for (const x of [d, ...others]) await expect(x.page.locator("#clips > article.clip")).toHaveCount(0);
}

/** Deletes a clip: the first tap arms Delete, the second deletes. */
export async function deleteClip(page: Page, c: Locator) {
  await c.getByRole("button", { name: "Delete for everyone in the room" }).click();
  await c.getByRole("button", { name: "Tap again to delete for everyone" }).click();
}
