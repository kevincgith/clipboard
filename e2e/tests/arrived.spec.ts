// Where a clip stands: each device tells the others (sealed, through the
// room) the newest clip it has. The sender's card says "Sent", then a tick
// with the devices' names once it's arrived ("✓ Study Phone", "✓ 2
// devices"); everyone else's copy says "Received".
import { test, expect, type Page } from "@playwright/test";
import { Device, newRoom, enter, sendText, card, expectNothingReadableSent } from "./support/app";

// The tests here run in order and share what they set up (the same devices,
// often a room): after one fails, the rest are skipped rather than run without
// what they need, so only the real failure is reported.
test.describe.configure({ mode: "serial" });

let laptop: Device, phone: Device, tablet: Device, code: string;
const all: Device[] = [];
const got = (page: Page, text: string) => card(page, text).locator(".got");

test.beforeAll(async ({ browser }) => {
  laptop = await Device.open(browser, { name: "Arrival Laptop" });
  phone = await Device.open(browser, { name: "Arrival Phone" });
  tablet = await Device.open(browser, { name: "Arrival Tablet" });
  all.push(laptop, phone, tablet);
  code = await newRoom(laptop);
});
test.afterAll(async () => {
  await expectNothingReadableSent(...all);
  for (const d of all) await d.close();
});

test("a clip shows Sent, then where it arrived, to its sender; Received to everyone else", async () => {
  await sendText(laptop, "first clip, from the laptop");
  await expect(got(laptop.page, "first clip, from the laptop")).toHaveText("Sent");
  await expect(got(laptop.page, "first clip, from the laptop")).not.toHaveClass(/\bon\b/);
  await enter(phone, code); // (it comes in: the clip arrives)
  await expect(got(laptop.page, "first clip, from the laptop")).toHaveText("Arrival Phone");
  await expect(got(laptop.page, "first clip, from the laptop")).toHaveAttribute("title", "Arrived on Arrival Phone");
  await expect(got(laptop.page, "first clip, from the laptop")).toHaveClass(/\bon\b/);
  // The phone's copy of it isn't its own: it was received.
  await expect(got(phone.page, "first clip, from the laptop")).toHaveText("Received");
  await expect(got(phone.page, "first clip, from the laptop")).toHaveAttribute("title", "Received from Arrival Laptop");
  // And the other way.
  await sendText(phone, "a reply, from the phone");
  await expect(got(phone.page, "a reply, from the phone")).toHaveText("Arrival Laptop");
  // What went up is sealed: the room sees no clip numbers and no names.
  const receipts = phone.upMessages().filter((m) => m.t === "got");
  expect(receipts.length).toBeGreaterThan(0);
  for (const m of receipts) expect(Object.keys(m).sort()).toEqual(["got", "t"]);
});

test("another device joining later counts too", async () => {
  await enter(tablet, code);
  const tick = got(laptop.page, "first clip, from the laptop");
  await expect(tick).toHaveText("2 devices");
  await expect(tick).toHaveAttribute("title", "Arrived on Arrival Phone and Arrival Tablet");
});

test("a device away when it's sent shows once it's back; the sender away then hears when it's back", async () => {
  await tablet.page.goto("about:blank"); // away
  await sendText(laptop, "second clip, while the tablet was away");
  const tick = got(laptop.page, "second clip, while the tablet was away");
  await expect(tick).toHaveText("Arrival Phone");
  await enter(tablet, code);
  await expect(tick).toHaveText("2 devices");

  // Now the sender's away when a device catches up: it's told on coming back.
  await tablet.page.goto("about:blank");
  await sendText(laptop, "third clip, then the laptop left");
  await laptop.page.goto("about:blank");
  await enter(tablet, code); // (its receipt goes to the phone; the laptop's not there)
  await expect(card(tablet.page, "third clip, then the laptop left")).toBeVisible();
  await enter(laptop, code);
  await expect(got(laptop.page, "third clip, then the laptop left")).toHaveText("2 devices");
});

test("the ticks are kept on the sender's device: still there after a reload with no one else in", async () => {
  await phone.page.goto("about:blank");
  await tablet.page.goto("about:blank");
  await laptop.page.reload();
  await expect(laptop.page.locator("#statusText")).toHaveText("Live", { timeout: 120_000 });
  await expect(got(laptop.page, "first clip, from the laptop")).toHaveText("2 devices");
  await expect(got(laptop.page, "third clip, then the laptop left")).toHaveText("2 devices");
});

test("a receipt the room made up, or not sealed with the room's key, is ignored", async () => {
  await sendText(laptop, "a clip no one else has yet");
  laptop.fromRoom({ t: "got", got: Buffer.from("Arrival Phone has everything").toString("base64") });
  laptop.fromRoom({ t: "got", upTo: 999999, by: "QUJD" }); // (an older shape: not a receipt at all)
  await laptop.page.waitForTimeout(800);
  await expect(got(laptop.page, "a clip no one else has yet")).toHaveText("Sent");
});
