// Clipboard. Copyright (C) 2026 Kevin Chan. https://github.com/kevincgith/clipboard
// Licensed under the GNU AGPL-3.0 only (see LICENSE), with an added term under its
// section 7(b): copies must keep the visible "Made by Kevin Chan" credit (see NOTICE).

// How much all rooms together hold: one Durable Object (named "all") keeping
// each room's total, so Clipboard as a whole stays under MAX_TOTAL_BYTES.
// The account's 5 GB of Durable Object storage is shared with the other
// apps' Workers (marksix-pool, the MJ one): filling it would stop them
// saving too, so Clipboard keeps to 3 GB of it.
//
// Rooms report their whole total each time (not a change), so a report that
// goes missing is put right by the next one.
//
// So that no one can fill it for everyone, it also keeps:
// - per network address, per day, how much has been sent and how many rooms
//   made (MAX_BYTES_PER_ADDRESS, MAX_ROOMS_PER_ADDRESS). Addresses are kept
//   only as a hash with the day in it, and each day's rows go the next day.
// - HELD_BACK_BYTES for rooms at least NEW_ROOM_MS old: a room made today
//   can't take the last of it, so a flood of new rooms can't stop the rooms
//   people already use.

import { DurableObject } from "cloudflare:workers";
import type { Env } from "./index";

// Cloudflare counts a GB as 1,000,000,000 bytes.
export const MAX_TOTAL_BYTES = 3_000_000_000;
export const HELD_BACK_BYTES = 500_000_000;
export const NEW_ROOM_MS = 24 * 3600_000;
export const MAX_BYTES_PER_ADDRESS = 500 * 1024 * 1024;
export const MAX_ROOMS_PER_ADDRESS = 50;
const DAY_MS = 24 * 3600_000;

// What a room may add: `total` it would hold then, `adds` how much more that
// is, `address` the sender's network address ("" when not known: tests, local
// development), `created` when the room was made.
export interface Ask {
  total: number;
  adds: number;
  address: string;
  created: number;
}

// true, or why not: Clipboard is "full", or this address has sent its day's
// worth ("quota").
export type Answer = true | "full" | "quota";

export class Budget extends DurableObject<Env> {
  // All rooms' totals added up, read once and then kept up to date by
  // store() (the only thing that changes them); and the last day whose
  // earlier address rows were let go.
  private sum: number | null = null;
  private swept = -1;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS rooms (code TEXT PRIMARY KEY, bytes INTEGER NOT NULL)");
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS addresses (key TEXT PRIMARY KEY, day INTEGER NOT NULL, bytes INTEGER NOT NULL DEFAULT 0, rooms INTEGER NOT NULL DEFAULT 0)",
    );
  }

  // Whether `code` may grow to `ask.total` bytes; if so, that's now its
  // total, and `ask.adds` is counted to its sender's address.
  async reserve(code: string, ask: Ask): Promise<Answer> {
    const key = ask.address ? await this.today(ask.address) : null;
    if (key && ask.adds > 0) {
      const sent = this.ctx.storage.sql.exec<{ bytes: number }>("SELECT bytes FROM addresses WHERE key = ?", key).toArray()[0]?.bytes ?? 0;
      if (sent + ask.adds > MAX_BYTES_PER_ADDRESS) return "quota";
    }
    const others = this.all() - this.bytesOf(code);
    const limit = Date.now() - ask.created >= NEW_ROOM_MS ? MAX_TOTAL_BYTES : MAX_TOTAL_BYTES - HELD_BACK_BYTES;
    if (others + ask.total > limit) return "full";
    // (From the hash on, nothing waits: no other ask can come between the
    // checks and what's counted.)
    this.store(code, ask.total);
    if (key && ask.adds > 0)
      this.ctx.storage.sql.exec(
        "INSERT INTO addresses (key, day, bytes) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET bytes = bytes + excluded.bytes",
        key,
        day(),
        ask.adds,
      );
    return true;
  }

  // Whether this address may make another room today (and if so, it's
  // counted). No address: yes.
  async allowRoom(address: string): Promise<boolean> {
    if (!address) return true;
    const key = await this.today(address);
    const made = this.ctx.storage.sql.exec<{ rooms: number }>("SELECT rooms FROM addresses WHERE key = ?", key).toArray()[0]?.rooms ?? 0;
    if (made >= MAX_ROOMS_PER_ADDRESS) return false;
    this.ctx.storage.sql.exec("INSERT INTO addresses (key, day, rooms) VALUES (?, ?, 1) ON CONFLICT (key) DO UPDATE SET rooms = rooms + 1", key, day());
    return true;
  }

  // What `code` holds now (0 when it's empty or gone).
  async record(code: string, total: number): Promise<void> {
    this.store(code, total);
  }

  // (Unchanged, nothing is written: a room's report usually says what its
  // reservation just stored.)
  private store(code: string, total: number) {
    const was = this.bytesOf(code), now = total > 0 ? total : 0;
    if (now === was) return;
    if (now > 0) this.ctx.storage.sql.exec("INSERT INTO rooms (code, bytes) VALUES (?, ?) ON CONFLICT (code) DO UPDATE SET bytes = excluded.bytes", code, now);
    else this.ctx.storage.sql.exec("DELETE FROM rooms WHERE code = ?", code);
    if (this.sum !== null) this.sum += now - was;
  }

  private bytesOf(code: string): number {
    return this.ctx.storage.sql.exec<{ bytes: number }>("SELECT bytes FROM rooms WHERE code = ?", code).toArray()[0]?.bytes ?? 0;
  }

  private all(): number {
    return (this.sum ??= this.ctx.storage.sql.exec<{ n: number }>("SELECT COALESCE(SUM(bytes), 0) AS n FROM rooms").one().n);
  }

  async total(): Promise<number> {
    return this.all();
  }

  // Today's key for an address (and earlier days' rows let go): a hash of
  // the day and the address, so the address itself is never kept.
  private async today(address: string): Promise<string> {
    const d = day();
    if (d !== this.swept) {
      this.ctx.storage.sql.exec("DELETE FROM addresses WHERE day < ?", d);
      this.swept = d;
    }
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${d}|${address}`));
    return [...new Uint8Array(hash, 0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
}

const day = () => Math.floor(Date.now() / DAY_MS);
