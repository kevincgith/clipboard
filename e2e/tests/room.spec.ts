// The room itself: Invite (the link and its QR code), copying the code,
// device names (Keep / Rename, renaming from your own chip, "2" for a second
// device of the same name), the room's name, the size bar, and who's here.
import { test, expect, type Page } from "@playwright/test";
import { Device, newRoom, enter, sendText, settled, attach, card, clips, toast, live, remember, askDialog, codeOf, expectNothingReadableSent } from "./support/app";
import { clipboardText } from "./support/page";
import crypto from "node:crypto";

// The tests here run in order and share what they set up (the same devices,
// often a room): after one fails, the rest are skipped rather than run without
// what they need, so only the real failure is reported.
test.describe.configure({ mode: "serial" });

let a: Device, b: Device, code: string;
const all: Device[] = [];
const device = async (browser: import("@playwright/test").Browser, name: string | null, contextOptions = {}) => {
  const d = await Device.open(browser, { name, contextOptions });
  all.push(d);
  return d;
};
test.beforeAll(async ({ browser }) => {
  a = await device(browser, "Kitchen Laptop");
  b = await device(browser, "Study Desktop");
  code = await newRoom(a);
  await enter(b, code);
});
test.afterAll(async () => {
  await expectNothingReadableSent(...all);
  for (const d of all) await d.close();
});

const fmt = (c: string) => `${c.slice(0, 5)} ${c.slice(5)}`;
const others = (page: Page) => page.locator("#devices .chip:not(.me)");
const myChip = (page: Page) => page.getByTitle("Rename this device (everyone in the room sees it)");

test("a room with nobody else in it shows the invite: its link, and a QR code of the link", async ({ browser }) => {
  const solo = await device(browser, "Lonely Laptop Alone");
  const code = await newRoom(solo);
  const { page } = solo;
  await page.bringToFront(); // (a page out of sight doesn't draw: the QR code is read from a drawing)
  const invite = page.locator("#invite");
  await expect(invite).toBeVisible();
  await expect(page.locator("#inviteText")).toHaveText(`No other device here yet. To add one, open this link on it, or go to app.kevinlhc.com/clipboard and enter ${fmt(code)}.`);
  await expect(page.getByRole("textbox", { name: "Room link" })).toHaveValue(`http://localhost:8790/#room=${code}`);
  const qr = page.getByRole("img", { name: "QR code of the room's link" });
  await expect(qr).toBeVisible();
  // The QR code reads as the link (read here with the browser's own reader).
  const read = await qr.evaluate(async (svg) => {
    const img = new Image();
    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(new XMLSerializer().serializeToString(svg));
    await img.decode();
    const canvas = Object.assign(document.createElement("canvas"), { width: 400, height: 400 });
    canvas.getContext("2d")!.drawImage(img, 0, 0, 400, 400);
    const found = await new (window as any).BarcodeDetector({ formats: ["qr_code"] }).detect(canvas);
    return found.map((f: { rawValue: string }) => f.rawValue);
  });
  expect(read).toEqual([`http://localhost:8790/#room=${code}`]);

  // Copy link.
  await page.getByRole("button", { name: "Copy link" }).click();
  await expect(toast(page)).toHaveText("Link copied. Open it on the other device.");
  expect(await clipboardText(page)).toBe(`http://localhost:8790/#room=${code}`);

  // Hide, and Invite again.
  await page.getByRole("button", { name: "Hide" }).click();
  await expect(invite).toBeHidden();
  await page.getByRole("button", { name: "Invite" }).click();
  await expect(invite).toBeVisible();
  await page.getByRole("button", { name: "Hide" }).click();
  await solo.close();
});

test("the lock and the note under the clips open the privacy box", async () => {
  const privacy = a.page.getByRole("dialog", { name: "How your clips are kept private" });
  await a.page.getByRole("button", { name: "End-to-end encrypted" }).click();
  await expect(privacy).toBeVisible();
  await privacy.getByRole("button", { name: "Got it" }).click();
  await expect(privacy).toBeHidden();
  await expect(a.page.locator("footer.note")).toContainText("Anyone with the room code can see and delete what's here.");
  await a.page.getByRole("button", { name: "More about privacy" }).click();
  await expect(privacy).toBeVisible();
  await expect(privacy.getByRole("heading", { name: "What it can't protect against" })).toBeVisible();
  await privacy.getByRole("button", { name: "Got it" }).click();
  await expect(privacy).toBeHidden();
});

test("the code button copies the room's code", async () => {
  await a.page.getByRole("button", { name: /Room code/ }).click();
  await expect(toast(a.page)).toHaveText(`Copied the code ${fmt(code)}`);
  expect(await clipboardText(a.page)).toBe(code);
});

test("devices in the room see each other come and go", async ({ browser }) => {
  await expect(others(a.page)).toHaveText(["Study Desktop"]);
  await expect(others(b.page)).toHaveText(["Kitchen Laptop"]);
  await expect(myChip(b.page)).toContainText("Study Desktop");
  await expect(myChip(b.page)).toContainText("you");
  // With someone else here, the invite stays shut, and says so.
  await expect(a.page.locator("#invite")).toBeHidden();
  await a.page.getByRole("button", { name: "Invite" }).click();
  await expect(a.page.locator("#inviteText")).toHaveText(`To add a device, open this link on it, or go to app.kevinlhc.com/clipboard and enter ${fmt(code)}.`);
  await a.page.getByRole("button", { name: "Hide" }).click();

  const c = await device(browser, "Hallway Tablet");
  await enter(c, code);
  await expect(others(a.page)).toHaveCount(2);
  await expect(others(a.page).filter({ hasText: "Hallway Tablet" })).toHaveCount(1);
  await expect(others(a.page).filter({ hasText: "Study Desktop" })).toHaveCount(1);
  await expect(others(b.page)).toHaveCount(2);
  await c.close();
  await expect(others(a.page)).toHaveText(["Study Desktop"]);
  await expect(others(b.page)).toHaveText(["Kitchen Laptop"]);
});

test("tapping your own chip renames this device, for everyone in the room", async () => {
  await myChip(a.page).click();
  const input = a.page.getByRole("textbox", { name: "This device's name (everyone in the room sees it)" });
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("Kitchen Laptop");
  // Escape keeps the name.
  await input.fill("A Name Thrown Away");
  await input.press("Escape");
  await expect(input).toBeHidden();
  await expect(myChip(a.page)).toContainText("Kitchen Laptop");

  await myChip(a.page).click();
  await input.fill("Kitchen Laptop Mk2");
  remember("Kitchen Laptop Mk2");
  await input.press("Enter");
  await expect(myChip(a.page)).toContainText("Kitchen Laptop Mk2");
  await expect(others(b.page)).toHaveText(["Kitchen Laptop Mk2"]);
  // What it sends now says so too.
  await sendText(a, "sent after the device was renamed");
  await expect(card(b.page, "sent after the device was renamed").locator(".sender")).toHaveText("Kitchen Laptop Mk2");
  // Kept on the device.
  expect(await a.page.evaluate(() => localStorage.getItem("clipboard.name"))).toBe(JSON.stringify("Kitchen Laptop Mk2"));

  // Renamed to a name another device here already has: it gets a number.
  await myChip(b.page).click();
  const other = b.page.getByRole("textbox", { name: "This device's name (everyone in the room sees it)" });
  await other.fill("Kitchen Laptop Mk2");
  await other.press("Enter");
  await expect(myChip(b.page)).toContainText("Kitchen Laptop Mk2 2");
  await expect(others(a.page)).toHaveText(["Kitchen Laptop Mk2 2"]);
  await myChip(b.page).click();
  await other.fill("Study Desktop");
  await other.press("Enter");
  await expect(others(a.page)).toHaveText(["Study Desktop"]);
});

test("the room's name is shown to everyone, and goes in the tab's title, the link and Your rooms", async () => {
  const { page } = a;
  await page.getByRole("button", { name: "Name this room", exact: true }).click();
  const input = page.getByRole("textbox", { name: "Room name (everyone in the room sees it)" });
  await expect(input).toBeFocused();
  await input.fill("Family Photos Room");
  remember("Family Photos Room");
  await input.press("Enter");
  for (const p of [a.page, b.page]) {
    await expect(p.locator("#roomName")).toHaveText("Family Photos Room");
    await expect(p).toHaveTitle("Family Photos Room - Clipboard");
    await expect.poll(() => new URL(p.url()).hash).toBe(`#room=${code}&name=Family+Photos+Room`);
  }
  await page.getByRole("button", { name: "Invite" }).click();
  await expect(page.getByRole("textbox", { name: "Room link" })).toHaveValue(`http://localhost:8790/#room=${code}&name=Family+Photos+Room`);
  await expect(page.locator("#inviteText")).toContainText("To add a device to “Family Photos Room”, open");
  await page.getByRole("button", { name: "Hide" }).click();

  // Renamed from the other device; Escape there changes nothing.
  await b.page.locator("#roomNameBtn").click();
  const other = b.page.getByRole("textbox", { name: "Room name (everyone in the room sees it)" });
  await other.fill("Not This Name After All");
  await other.press("Escape");
  await expect(b.page.locator("#roomName")).toHaveText("Family Photos Room");
  await b.page.locator("#roomNameBtn").click();
  await other.fill("Family Photos 2026");
  remember("Family Photos 2026");
  await other.press("Enter");
  await expect(page.locator("#roomName")).toHaveText("Family Photos 2026");

  // A link's name is only a label: the room shows its own.
  await b.page.goto(`/#room=${code}&name=Some+Other+Label`);
  await expect(b.page.locator("#roomName")).toHaveText("Family Photos 2026");
  await expect.poll(() => new URL(b.page.url()).hash).toBe(`#room=${code}&name=Family+Photos+2026`);

  // Home: the room is listed by its name.
  await page.getByRole("button", { name: "Leave the room" }).click();
  await expect(page.locator("#recentList")).toContainText("Family Photos 2026");
  await expect(page.locator("#recentList")).toContainText(fmt(code));
  await page.locator("#recentList").getByRole("button", { name: /Family Photos 2026/ }).click();
  await live(page);
  await expect(page.locator("#roomName")).toHaveText("Family Photos 2026");
});

test("the size bar shows how much the room holds, out of 500 MB", async () => {
  const { page } = a;
  await expect(page.locator("#usageOf")).toHaveText(" of 500 MB");
  const before = await page.locator("#usageText").textContent();
  const fill = () => page.locator("#usageFill").evaluate((e) => parseFloat((e as HTMLElement).style.width));
  const startFill = await fill();
  await attach(a, [{ name: "two-megabytes.bin", mimeType: "application/octet-stream", buffer: crypto.randomBytes(2 * 1024 * 1024) }]);
  await settled(page);
  await expect(page.locator("#usageText")).not.toHaveText(before!);
  await expect(page.locator("#usageText")).toHaveText(/^2\.\d MB$/);
  await expect(b.page.locator("#usageText")).toHaveText(/^2\.\d MB$/);
  expect(await fill()).toBeGreaterThan(startFill);
  await expect(page.locator("#usage")).toHaveAttribute("title", /^This room holds 2\.\d MB of its 500 MB\. Past that, its oldest clips go\.$/);
});

test("a device going by a guessed name is asked once whether to Keep it or Rename it", async ({ browser }) => {
  const d = await device(browser, null); // the page guesses: "Mac"
  await enter(d, code);
  const prompt = d.page.locator("#namePrompt");
  await expect(prompt).toBeVisible();
  await expect(prompt).toContainText("Others see this device as “Mac”.");
  await expect(others(a.page)).toContainText(["Mac"]);
  await prompt.getByRole("button", { name: "Keep" }).click();
  await expect(prompt).toBeHidden();
  await d.page.reload();
  await live(d.page);
  await expect(prompt).toBeHidden();
  await d.close();

  const e = await device(browser, null);
  await enter(e, code);
  await e.page.locator("#namePrompt").getByRole("button", { name: "Rename" }).click();
  const input = e.page.getByRole("textbox", { name: "This device's name (everyone in the room sees it)" });
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("Mac");
  await input.fill("Hallway iMac Desk");
  remember("Hallway iMac Desk");
  await input.press("Enter");
  await expect(e.page.locator("#namePrompt")).toBeHidden();
  await expect(others(a.page)).toContainText(["Hallway iMac Desk"]);
  await e.close();
});

test("a second device of the same name gets a 2 in that room", async ({ browser }) => {
  const first = await device(browser, "Twin Laptop Name");
  const second = await device(browser, "Twin Laptop Name");
  const room = await newRoom(first);
  await sendText(first, "the first twin was here first");
  await enter(second, room);
  await expect(myChip(second.page)).toContainText("Twin Laptop Name 2");
  await expect(others(first.page)).toHaveText(["Twin Laptop Name 2"]);
  await expect(myChip(first.page)).toContainText("Twin Laptop Name");
  await expect(myChip(first.page)).not.toContainText("Twin Laptop Name 2");
  await sendText(second, "and the second twin came after");
  await expect(card(first.page, "and the second twin came after").locator(".sender")).toHaveText("Twin Laptop Name 2");
  await expect(card(second.page, "the first twin was here first").locator(".sender")).toHaveText("Twin Laptop Name");
  // Kept for that room, on that device.
  await second.page.reload();
  await live(second.page);
  await expect(myChip(second.page)).toContainText("Twin Laptop Name 2");
  await expect(clips(second.page)).toHaveCount(2);
});

test("Delete room clears every clip for everyone, then takes the room off this device's list and leaves it", async ({ browser }) => {
  const mine = await device(browser, "Deleting Laptop");
  const theirs = await device(browser, "Watching Phone");
  const code = await newRoom(mine);
  await enter(theirs, code);
  await sendText(mine, "a clip in a room about to be deleted");
  await expect(card(theirs.page, "a clip in a room about to be deleted")).toBeVisible();
  const { page } = mine;
  // Asked first; No changes nothing.
  await page.getByRole("button", { name: "Delete room" }).click();
  await expect(askDialog(page)).toContainText("All 1 clip in it is deleted for everyone, and it comes off this device's list. Anyone with the code can still open it, empty.");
  await askDialog(page).getByRole("button", { name: "Cancel" }).click();
  await expect(clips(page)).toHaveCount(1);
  await page.getByRole("button", { name: "Delete room" }).click();
  await askDialog(page).getByRole("button", { name: "Delete room" }).click();
  await expect(toast(page)).toHaveText("Room deleted.");
  await expect(page.locator("#home")).toBeVisible();
  await expect(page.locator("#recentList")).not.toContainText(fmt(code));
  await expect(clips(theirs.page)).toHaveCount(0); // gone for the other device too, which stays in the (empty) room
  await live(theirs.page);
});

test("sending a clip keeps the name a device was shown as, so it isn't asked again", async ({ browser }) => {
  const d = await device(browser, null); // the page guesses: "Mac"
  await enter(d, code);
  await expect(d.page.locator("#namePrompt")).toBeVisible();
  await sendText(d, "sent before answering the name prompt");
  await expect(d.page.locator("#namePrompt")).toBeHidden();
  expect(await d.page.evaluate(() => localStorage.getItem("clipboard.name"))).toBe(JSON.stringify("Mac"));
  await d.page.reload();
  await live(d.page);
  await expect(d.page.locator("#namePrompt")).toBeHidden();
});

test("pasting a room's link into Join opens the room, with no tap on Join", async ({ browser }) => {
  const d = await device(browser, "Paste Join Laptop");
  await d.page.goto("/");
  await d.page.evaluate((t) => navigator.clipboard.writeText(t), `http://localhost:8790/#room=${code}`);
  await d.page.getByRole("textbox", { name: "Room code or link" }).focus();
  await d.page.keyboard.press("ControlOrMeta+V");
  await live(d.page);
  expect(codeOf(d.page)).toBe(code);
});

test("New room has its key made already: a spare room is made ready while the home page is open", async ({ browser }) => {
  const d = await device(browser, "Slow Old Phone");
  // Making a key is slow (as on an old phone), and each making is noted.
  await d.context.addInitScript(() => {
    const w = window as unknown as { kdf: number[] };
    w.kdf = [];
    const real = crypto.subtle.deriveBits.bind(crypto.subtle);
    crypto.subtle.deriveBits = async (...a: Parameters<SubtleCrypto["deriveBits"]>) => {
      const pbkdf2 = (a[0] as { name?: string })?.name === "PBKDF2";
      if (pbkdf2) w.kdf.push(Date.now());
      const r = await real(...a);
      if (pbkdf2) await new Promise((x) => setTimeout(x, 3000));
      return r;
    };
  });
  await d.page.goto("/");
  await expect.poll(() => d.page.evaluate(() => (window as unknown as { kdf: number[] }).kdf.length)).toBe(1); // made while the page sits there
  await d.page.waitForTimeout(3200); // (and done)
  const tapped = Date.now();
  await d.page.getByRole("button", { name: "New room" }).click();
  await live(d.page);
  const made = await d.page.evaluate(() => (window as unknown as { kdf: number[] }).kdf);
  expect(made.filter((t) => t >= tapped)).toEqual([]); // none made after the tap
  // Back home: another spare is made ready (the first is never used twice).
  await d.page.getByRole("button", { name: "Leave the room" }).click();
  await expect.poll(() => d.page.evaluate(() => (window as unknown as { kdf: number[] }).kdf.length)).toBe(2);
});

test("a nearly full room turns its meter amber, then red, and says when clips were let go to make room", async ({ browser }) => {
  const d = await device(browser, "Full Room Laptop");
  await enter(d, code);
  const usage = d.page.locator("#usage");
  const MB = 1024 * 1024;
  d.fromRoom({ t: "usage", bytes: 455 * MB });
  await expect(usage).toHaveClass(/\bnear\b/);
  await expect(usage).toHaveAttribute("title", /nearly full: the next clips will push out its oldest ones/);
  await expect(usage).toHaveAttribute("aria-valuetext", /nearly full/);
  d.fromRoom({ t: "usage", bytes: 495 * MB });
  await expect(usage).toHaveClass(/\bfull\b/);
  await expect(usage).not.toHaveClass(/\bnear\b/);
  // The room lets its two oldest clips go to make room: said.
  await sendText(d, "an old clip, let go to make room");
  await sendText(d, "another old clip, let go to make room");
  // (Their ids, from the clips the room sent this device.)
  const ids = d.frames
    .filter((f) => f.dir === "down" && typeof f.data !== "string")
    .map((f) => JSON.parse((f.data as Buffer).toString("utf8", 4, 4 + (f.data as Buffer).readUInt32BE(0))))
    .filter((m) => m.t === "clip")
    .map((m) => m.clip.id as number);
  const before = await clips(d.page).count();
  d.fromRoom({ t: "deleted", ids: ids.slice(0, 2), full: true });
  await expect(clips(d.page)).toHaveCount(before - 2);
  await expect(toast(d.page)).toHaveText("The room was full: its 2 oldest clips were removed to make room.");
  d.fromRoom({ t: "usage", bytes: 10 * MB });
  await expect(usage).not.toHaveClass(/\b(near|full)\b/);
  await d.close();
});
