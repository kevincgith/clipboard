// The Budget Durable Object (src/budget.ts): how much all rooms hold
// together, room for rooms already in use, and each network address's daily
// share of bytes and rooms. Each test uses a Budget of its own (storage is
// kept from one test to the next), apart from the "all" one rooms report to.

import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { HELD_BACK_BYTES, MAX_BYTES_PER_ADDRESS, MAX_ROOMS_PER_ADDRESS, MAX_TOTAL_BYTES, NEW_ROOM_MS } from "../src/budget";

const DAY_MS = 24 * 3600_000;
const budget = () => env.BUDGET.getByName(`budget-test-${crypto.randomUUID()}`);
type Stub = ReturnType<typeof budget>;
const old = () => Date.now() - NEW_ROOM_MS - 60_000; // made more than a day ago
const fresh = () => Date.now(); // made just now
const addresses = (b: Stub) =>
  runInDurableObject(b, (_, state) => state.storage.sql.exec<{ key: string; day: number; bytes: number; rooms: number }>("SELECT * FROM addresses ORDER BY day").toArray());
// Make every address's row look a day older (as if the day had turned).
const yesterday = (b: Stub) => runInDurableObject(b, (budget, state) => {
  state.storage.sql.exec("UPDATE addresses SET day = day - 1");
  (budget as unknown as { swept: number }).swept = -1; // (as if the day had turned)
});
const keyFor = async (address: string, day = Math.floor(Date.now() / DAY_MS)) => {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${day}|${address}`));
  return [...new Uint8Array(hash, 0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
};

describe("the budget", () => {
  it("keeps each room's whole total, replaced by each report, and forgets a room at 0", async () => {
    const b = budget();
    expect(await b.total()).toBe(0);
    await b.record("room-a", 1000);
    await b.record("room-b", 500);
    expect(await b.total()).toBe(1500);
    await b.record("room-a", 200); // the whole total, not a change
    expect(await b.total()).toBe(700);
    await b.record("room-a", 0);
    expect(await b.total()).toBe(500);
    await b.record("room-b", -5); // nothing to hold
    expect(await b.total()).toBe(0);
    await runInDurableObject(b, (_, state) => expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM rooms").one().n).toBe(0));
  });

  it("lets a room grow while all rooms together stay within 3 GB", async () => {
    const b = budget();
    await b.record("others", MAX_TOTAL_BYTES - 10_000);
    expect(await b.reserve("mine", { total: 10_000, adds: 10_000, address: "", created: old() })).toBe(true);
    expect(await b.total()).toBe(MAX_TOTAL_BYTES); // exactly full is fine
    // A room's own total doesn't count against it: only the others'.
    expect(await b.reserve("mine", { total: 10_000, adds: 0, address: "", created: old() })).toBe(true);
    expect(await b.reserve("mine", { total: 10_001, adds: 1, address: "", created: old() })).toBe("full");
    expect(await b.total()).toBe(MAX_TOTAL_BYTES); // refused: nothing changed
    // Smaller is always fine.
    expect(await b.reserve("mine", { total: 5_000, adds: 0, address: "", created: old() })).toBe(true);
    expect(await b.total()).toBe(MAX_TOTAL_BYTES - 5_000);
  });

  it("keeps the last 500 MB back from rooms made in the last day", async () => {
    const b = budget();
    const open = MAX_TOTAL_BYTES - HELD_BACK_BYTES;
    await b.record("others", open - 1000);
    expect(await b.reserve("new", { total: 1000, adds: 1000, address: "", created: fresh() })).toBe(true);
    expect(await b.reserve("new", { total: 1001, adds: 1, address: "", created: fresh() })).toBe("full");
    // A day old, it may use what's held back.
    expect(await b.reserve("new", { total: 1001, adds: 1, address: "", created: Date.now() - NEW_ROOM_MS })).toBe(true);
    expect(await b.reserve("used", { total: HELD_BACK_BYTES - 1, adds: 1, address: "", created: old() })).toBe(true);
    expect(await b.total()).toBe(MAX_TOTAL_BYTES);
  });

  it("holds each address to 500 MiB sent a day, counting only what's added", async () => {
    const b = budget();
    const ip = "198.51.100.20";
    expect(await b.reserve("r1", { total: MAX_BYTES_PER_ADDRESS - 100, adds: MAX_BYTES_PER_ADDRESS - 100, address: ip, created: old() })).toBe(true);
    expect(await b.reserve("r2", { total: 100, adds: 100, address: ip, created: old() })).toBe(true); // exactly the day's worth
    expect(await b.reserve("r2", { total: 101, adds: 1, address: ip, created: old() })).toBe("quota");
    expect(await b.total()).toBe(MAX_BYTES_PER_ADDRESS); // refused: r2's total stays
    // A change that adds nothing (a rename that shrinks) isn't held to it, nor counted.
    expect(await b.reserve("r2", { total: 50, adds: 0, address: ip, created: old() })).toBe(true);
    expect(await b.reserve("r2", { total: 40, adds: -10, address: ip, created: old() })).toBe(true);
    expect((await addresses(b))[0].bytes).toBe(MAX_BYTES_PER_ADDRESS);
    // Another address, or none, isn't held to this one's.
    expect(await b.reserve("r3", { total: 1000, adds: 1000, address: "198.51.100.21", created: old() })).toBe(true);
    expect(await b.reserve("r4", { total: 1000, adds: 1000, address: "", created: old() })).toBe(true);
    expect((await addresses(b)).map((r) => r.bytes).sort((x, y) => x - y)).toEqual([1000, MAX_BYTES_PER_ADDRESS]);
  });

  it("asks about an address's share before Clipboard's space, and counts neither when either says no", async () => {
    const b = budget();
    const ip = "198.51.100.22";
    await b.record("others", MAX_TOTAL_BYTES);
    expect(await b.reserve("r", { total: 10, adds: 10, address: ip, created: old() })).toBe("full");
    expect(await addresses(b)).toEqual([]); // nothing counted to it
    await b.record("others", 0);
    // Its whole day's worth is still there to send.
    expect(await b.reserve("r", { total: MAX_BYTES_PER_ADDRESS, adds: MAX_BYTES_PER_ADDRESS, address: ip, created: old() })).toBe(true);
    await b.record("others", MAX_TOTAL_BYTES);
    expect(await b.reserve("r", { total: MAX_BYTES_PER_ADDRESS + 1, adds: 1, address: ip, created: old() })).toBe("quota");
  });

  it("lets each address make 50 rooms a day, and anyone with no address any number", async () => {
    const b = budget();
    for (let i = 0; i < MAX_ROOMS_PER_ADDRESS; i++) expect(await b.allowRoom("198.51.100.30")).toBe(true);
    expect(await b.allowRoom("198.51.100.30")).toBe(false);
    expect(await b.allowRoom("198.51.100.30")).toBe(false); // still no, and not counted past 50
    expect((await addresses(b))[0].rooms).toBe(MAX_ROOMS_PER_ADDRESS);
    expect(await b.allowRoom("198.51.100.31")).toBe(true);
    for (let i = 0; i < MAX_ROOMS_PER_ADDRESS + 5; i++) expect(await b.allowRoom("")).toBe(true);
    expect(await addresses(b)).toHaveLength(2); // no row for "no address"
  });

  it("keeps an address's bytes and rooms in one row", async () => {
    const b = budget();
    const ip = "198.51.100.32";
    expect(await b.allowRoom(ip)).toBe(true);
    expect(await b.reserve("r", { total: 300, adds: 300, address: ip, created: old() })).toBe(true);
    expect(await b.allowRoom(ip)).toBe(true);
    expect(await b.reserve("r", { total: 500, adds: 200, address: ip, created: old() })).toBe(true);
    const rows = await addresses(b);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ bytes: 500, rooms: 2 });
  });

  it("keeps addresses only as a hash with the day in it", async () => {
    const b = budget();
    const ip = "198.51.100.33";
    await b.allowRoom(ip);
    const [row] = await addresses(b);
    expect(row.key).toMatch(/^[0-9a-f]{32}$/);
    expect(row.key).toBe(await keyFor(ip));
    expect(row.key).not.toBe(await keyFor(ip, row.day - 1)); // a different key every day
    expect(row.day).toBe(Math.floor(Date.now() / DAY_MS));
    const everything = await runInDurableObject(b, (_, state) => JSON.stringify(state.storage.sql.exec("SELECT * FROM addresses").toArray()));
    expect(everything).not.toContain(ip);
    expect(everything).not.toContain("198.51.100");
  });

  it("starts each address afresh the next day, and lets the day before go", async () => {
    const b = budget();
    const ip = "198.51.100.34";
    for (let i = 0; i < MAX_ROOMS_PER_ADDRESS; i++) await b.allowRoom(ip);
    expect(await b.reserve("r", { total: MAX_BYTES_PER_ADDRESS, adds: MAX_BYTES_PER_ADDRESS, address: ip, created: old() })).toBe(true);
    expect(await b.allowRoom(ip)).toBe(false);
    expect(await b.reserve("r2", { total: 1, adds: 1, address: ip, created: old() })).toBe("quota");
    await yesterday(b);
    // The next day: a full day's worth again, of rooms and of bytes.
    expect(await b.allowRoom(ip)).toBe(true);
    expect(await b.reserve("r2", { total: 1000, adds: 1000, address: ip, created: old() })).toBe(true);
    const rows = await addresses(b);
    expect(rows).toHaveLength(1); // yesterday's row is gone
    expect(rows[0]).toMatchObject({ rooms: 1, bytes: 1000, day: Math.floor(Date.now() / DAY_MS) });
    // Days already gone are let go when any address is next asked about,
    // whichever it is; rooms' totals stay.
    await yesterday(b);
    await b.reserve("r3", { total: 1, adds: 1, address: "198.51.100.35", created: old() });
    expect((await addresses(b)).map((r) => r.bytes)).toEqual([1]);
    expect(await b.total()).toBe(MAX_BYTES_PER_ADDRESS + 1000 + 1);
  });
});
