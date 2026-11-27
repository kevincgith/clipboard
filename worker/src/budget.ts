// How much all rooms together hold: one Durable Object (named "all") keeping
// each room's total, so Clipboard as a whole stays under MAX_TOTAL_BYTES.
// The account's 5 GB of Durable Object storage is shared with the other
// apps' Workers (marksix-pool, the MJ one): filling it would stop them
// saving too, so Clipboard keeps to 3 GB of it.
//
// Rooms report their whole total each time (not a change), so a report that
// goes missing is put right by the next one.

import { DurableObject } from "cloudflare:workers";
import type { Env } from "./index";

// Cloudflare counts a GB as 1,000,000,000 bytes.
export const MAX_TOTAL_BYTES = 3_000_000_000;

export class Budget extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS rooms (code TEXT PRIMARY KEY, bytes INTEGER NOT NULL)");
  }

  // Whether `code` may grow to `total` bytes; if so, that's now its total.
  async reserve(code: string, total: number): Promise<boolean> {
    const { others } = this.ctx.storage.sql
      .exec<{ others: number }>("SELECT COALESCE(SUM(bytes), 0) AS others FROM rooms WHERE code != ?", code)
      .one();
    if (others + total > MAX_TOTAL_BYTES) return false;
    this.record(code, total);
    return true;
  }

  // What `code` holds now (0 when it's empty or gone).
  async record(code: string, total: number): Promise<void> {
    if (total > 0) this.ctx.storage.sql.exec("INSERT INTO rooms (code, bytes) VALUES (?, ?) ON CONFLICT (code) DO UPDATE SET bytes = excluded.bytes", code, total);
    else this.ctx.storage.sql.exec("DELETE FROM rooms WHERE code = ?", code);
  }

  async total(): Promise<number> {
    return this.ctx.storage.sql.exec<{ n: number }>("SELECT COALESCE(SUM(bytes), 0) AS n FROM rooms").one().n;
  }
}
