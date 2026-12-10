// The connection: reconnecting by itself after the server drops it, a clip
// sent meanwhile going once when it's back, a room that's gone (404), and
// old-style room codes.
import { test, expect } from "@playwright/test";
import { Device, newRoom, enter, sendText, card, clips, toast, statusText, live, remember, expectNothingReadableSent } from "./support/app";
import crypto from "node:crypto";

// The tests here run in order and share what they set up (the same devices,
// often a room): after one fails, the rest are skipped rather than run without
// what they need, so only the real failure is reported.
test.describe.configure({ mode: "serial" });

let a: Device, b: Device, code: string;
const all: Device[] = [];
test.beforeAll(async ({ browser }) => {
  a = await Device.open(browser, { name: "Kitchen Laptop" });
  b = await Device.open(browser, { name: "Study Desktop" });
  all.push(a, b);
  code = await newRoom(a);
  await enter(b, code);
});
test.afterAll(async () => {
  await expectNothingReadableSent(...all);
  for (const d of all) await d.close();
});

const ALPHABET = "34679ACDEFGHJKMNPQRTUVWXY";
const randomCode = (n = 10) => Array.from(crypto.randomBytes(n), (x) => ALPHABET[x % ALPHABET.length]).join("");
const OLD_ROOM = "That's a room from before rooms were encrypted, and it's gone. Open a new room: its code is longer.";

test("when the server drops the line, the room says so and reconnects by itself", async () => {
  a.holdConnections();
  a.dropConnections();
  await expect(statusText(a.page)).toHaveText("Offline");
  await expect(a.page.locator("#status")).toHaveAttribute("title", "Not connected. Trying again...");
  // (It is trying: a new connection is waiting to be let through.)
  // The other device sees it go.
  await expect(b.page.locator("#devices .chip:not(.me)")).toHaveCount(0);
  // What needs the line says it isn't there.
  await sendText(b, "a clip from before the drop, to edit");
  await expect(card(a.page, "a clip from before the drop, to edit")).toHaveCount(0); // (not heard: the line is down)
  await a.page.locator("#roomNameBtn").click();
  await a.page.getByRole("textbox", { name: "Room name (everyone in the room sees it)" }).fill("Offline Rename Attempt");
  await a.page.getByRole("textbox", { name: "Room name (everyone in the room sees it)" }).press("Enter");
  await expect(toast(a.page)).toHaveText("Not connected. Try again when the room is live.");
  remember("Offline Rename Attempt");

  a.letConnect();
  await live(a.page);
  await expect(b.page.locator("#devices .chip:not(.me)")).toHaveText(["Kitchen Laptop"]);
  // Back, with what it missed.
  await expect(card(a.page, "a clip from before the drop, to edit")).toBeVisible();
  await expect(a.page.locator("#roomName")).toHaveText("Name this room");
});

test("a clip sent while the line is down waits, and goes once when it's back", async () => {
  const before = await clips(b.page).count();
  a.holdConnections();
  a.dropConnections();
  await expect(statusText(a.page)).not.toHaveText("Live");
  await a.page.getByLabel("Text to send").fill("typed while the line was down");
  remember("typed while the line was down");
  await a.page.getByRole("button", { name: "Send", exact: true }).click();
  const pending = a.page.locator("#clips > article.clip.pending");
  await expect(pending).toHaveCount(1);
  await expect(pending).toContainText("typed while the line was down");
  await expect(pending).toContainText("sending...");
  await expect(card(b.page, "typed while the line was down")).toHaveCount(0);

  a.letConnect();
  await live(a.page);
  await expect(card(b.page, "typed while the line was down")).toHaveCount(1);
  await expect(pending).toHaveCount(0);
  await expect(card(a.page, "typed while the line was down")).toHaveCount(1);
  await expect(clips(b.page)).toHaveCount(before + 1);
});

test("a line that goes quiet as a clip goes is checked within seconds, then opened again, and the clip goes", async () => {
  a.holdConnections();
  a.silenceConnections(); // (the signal goes: nothing gets through, and the line isn't closed)
  await a.page.getByLabel("Text to send").fill("sent just as the signal went");
  remember("sent just as the signal went");
  const t = Date.now();
  await a.page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(statusText(a.page)).toHaveText("Checking", { timeout: 8000 });
  await expect(a.page.locator("#status")).toHaveAttribute("title", "The room hasn't answered yet. Checking the connection...");
  await expect(statusText(a.page)).toHaveText(/^(Offline|Reconnecting)$/, { timeout: 8000 });
  expect(Date.now() - t).toBeLessThan(15000); // (it used to say Live for over a minute)
  await expect(card(b.page, "sent just as the signal went")).toHaveCount(0);
  a.letConnect();
  await live(a.page);
  await expect(card(b.page, "sent just as the signal went")).toHaveCount(1);
  await expect(a.page.locator("#clips > article.clip.pending")).toHaveCount(0);
});

test("a clip that was on its way as the line dropped is sent again, and the room keeps it once", async () => {
  const before = await clips(b.page).count();
  a.dropAfterNextClip();
  await a.page.getByLabel("Text to send").fill("sent just as the line dropped");
  remember("sent just as the line dropped");
  await a.page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(card(b.page, "sent just as the line dropped")).toHaveCount(1);
  await live(a.page);
  await expect(a.page.locator("#clips > article.clip.pending")).toHaveCount(0);
  await expect(card(a.page, "sent just as the line dropped")).toHaveCount(1);
  // It went up twice (once as the line dropped, again once back), with one nonce...
  const ups = a.upMessages().filter((m) => m.t === "clip");
  const nonce = ups[ups.length - 1].nonce;
  expect(ups.filter((m) => m.nonce === nonce)).toHaveLength(2);
  // ...and the room kept it once, for everyone.
  await expect(clips(b.page)).toHaveCount(before + 1);
  await b.page.reload();
  await live(b.page);
  await expect(card(b.page, "sent just as the line dropped")).toHaveCount(1);
});

test("a code that opens no room says so (most likely a typo), and Try another code goes back with it to fix", async ({ browser }) => {
  const d = await Device.open(browser, { name: "Typo Laptop" });
  all.push(d);
  const code = randomCode();
  remember(code);
  await d.page.goto(`/#room=${code}`);
  await expect(statusText(d.page)).toHaveText("No such room");
  const empty = d.page.locator("#empty");
  await expect(empty).toContainText("No room with this code");
  await expect(empty).toContainText(`Check ${code.slice(0, 5)} ${code.slice(5)} for a typo. (A room is also removed 30 days after it was last used.)`);
  await expect(d.page.locator("#composer")).toBeHidden();
  await expect(d.page.getByRole("button", { name: "Invite" })).toBeHidden();
  await expect(d.page.getByRole("button", { name: "Clear all" })).toBeHidden();
  // Nothing to delete, and a room's rules don't apply: no room footer.
  await expect(d.page.getByRole("button", { name: "Delete room" })).toBeHidden();
  await expect(d.page.locator("#roomNote")).toBeHidden();
  await empty.getByRole("button", { name: "Try another code" }).click();
  await expect(d.page.getByRole("button", { name: "New room" })).toBeVisible();
  await expect(d.page.getByRole("textbox", { name: "Room code or link" })).toHaveValue(`${code.slice(0, 5)} ${code.slice(5)}`);
  await expect(d.page.getByRole("textbox", { name: "Room code or link" })).toBeFocused();
  await expect(d.page.getByRole("heading", { name: "Your rooms" })).toBeHidden();
  expect(await d.page.evaluate(() => localStorage.getItem("clipboard.rooms"))).toBe("[]");
});

test("a room this device had that's gone says so, and is taken off Your rooms", async ({ browser }) => {
  const d = await Device.open(browser, { name: "Late Visitor Laptop" });
  all.push(d);
  const gone = randomCode();
  remember(gone);
  await d.page.goto("/");
  await d.page.evaluate((code) => localStorage.setItem("clipboard.rooms", JSON.stringify([{ code, at: Date.now() - 40 * 86400_000 }])), gone);
  await d.page.goto(`/#room=${gone}`);
  await expect(statusText(d.page)).toHaveText("Room closed");
  const empty = d.page.locator("#empty");
  await expect(empty).toContainText("This room is gone");
  await expect(empty).toContainText("Rooms are removed 30 days after they were last used. Go back and open a new one.");
  await expect(empty.getByRole("button", { name: "Try another code" })).toHaveCount(0);
  await expect(d.page.locator("#composer")).toBeHidden();
  // Nothing can be dropped or pasted into it.
  await d.page.getByRole("button", { name: "Leave the room" }).click();
  await expect(d.page.getByRole("button", { name: "New room" })).toBeVisible();
  await expect(d.page.getByRole("heading", { name: "Your rooms" })).toBeHidden();
  expect(await d.page.evaluate(() => localStorage.getItem("clipboard.rooms"))).toBe("[]");
});

test("an old 6-character room code, typed or in a link, says that room is gone", async ({ browser }) => {
  const d = await Device.open(browser, { name: "Old Link Laptop" });
  all.push(d);
  const old = randomCode(6);
  await d.page.goto("/");
  await d.page.getByRole("textbox", { name: "Room code or link" }).fill(old.toLowerCase());
  await d.page.getByRole("button", { name: "Join" }).click();
  await expect(toast(d.page)).toHaveText(OLD_ROOM);
  await expect(d.page.locator("#home")).toBeVisible();

  await d.page.goto(`/#room=${old}`);
  await expect(toast(d.page)).toHaveText(OLD_ROOM);
  await expect(d.page.locator("#home")).toBeVisible();
  await expect(d.page).toHaveURL(/\/$/); // the old link is taken out of the address
  // Nothing was asked of the server for it.
  expect(d.requests.filter((r) => r.url.includes(":8788"))).toEqual([]);
  expect(d.connections).toBe(0);
});
