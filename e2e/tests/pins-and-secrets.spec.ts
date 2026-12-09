// Pinned clips (the pin button on every card, and "Pin to top" in the
// editor) and secret clips (dots until Reveal; Copy without showing; not
// found by search; made secret or not by editing).
import { test, expect, type Page } from "@playwright/test";
import { Device, newRoom, enter, sendText, clearRoom, card, clips, toast, expectNothingReadableSent } from "./support/app";
import { clipboardText } from "./support/page";

// The tests here run in order and share what they set up (the same devices,
// often a room): after one fails, the rest are skipped rather than run without
// what they need, so only the real failure is reported.
test.describe.configure({ mode: "serial" });

const PIN = "Pin to the top, for everyone in the room";
const UNPIN = "Pinned to the top for everyone in the room. Unpin";
const pinButton = (page: Page, text: string) => card(page, text).getByRole("button", { name: PIN, exact: true });
const unpinButton = (page: Page, text: string) => card(page, text).getByRole("button", { name: UNPIN, exact: true });
/** The text of each clip shown, top to bottom. */
const order = (page: Page) => clips(page).locator(".body .txt:not(.mask)").allTextContents();

let a: Device, b: Device, code: string;
const extra: Device[] = [];
test.beforeAll(async ({ browser }) => {
  a = await Device.open(browser, { name: "Kitchen Laptop" });
  b = await Device.open(browser, { name: "Study Desktop" });
  code = await newRoom(a);
  await enter(b, code);
});
test.beforeEach(async () => {
  await clearRoom(a, b);
});
test.afterAll(async () => {
  await expectNothingReadableSent(a, b, ...extra);
  for (const d of [a, b, ...extra]) await d.close();
});

test.describe("pinned clips", () => {
  test.beforeEach(async () => {
    for (const t of ["the oldest clip, pinned later", "the middle clip of three", "the newest clip of three"]) await sendText(a, t);
    await expect(clips(b.page)).toHaveCount(3);
  });

  test("one tap on a card's pin pins it to the top for everyone, and another unpins it", async () => {
    const newestFirst = ["the newest clip of three", "the middle clip of three", "the oldest clip, pinned later"];
    expect(await order(b.page)).toEqual(newestFirst);
    // Every card has a pin, faint until used (and not only on hover).
    await a.page.mouse.move(1, 1);
    for (const t of newestFirst) await expect(pinButton(a.page, t)).toBeVisible();

    await pinButton(b.page, "the oldest clip, pinned later").click();
    await expect(toast(b.page)).toHaveText("Pinned to the top.");
    for (const page of [a.page, b.page]) {
      await expect(unpinButton(page, "the oldest clip, pinned later")).toBeVisible();
      await expect(card(page, "the oldest clip, pinned later")).toHaveClass(/\bpinned\b/);
      await expect.poll(() => order(page)).toEqual(["the oldest clip, pinned later", "the newest clip of three", "the middle clip of three"]);
      // Pinning isn't an edit.
      await expect(card(page, "the oldest clip, pinned later").locator(".edited")).toHaveCount(0);
    }

    // Unpinned from the other device.
    await unpinButton(a.page, "the oldest clip, pinned later").click();
    await expect(toast(a.page)).toHaveText("Unpinned.");
    for (const page of [a.page, b.page]) {
      await expect(pinButton(page, "the oldest clip, pinned later")).toBeVisible();
      await expect(card(page, "the oldest clip, pinned later")).not.toHaveClass(/\bpinned\b/);
      await expect.poll(() => order(page)).toEqual(newestFirst);
    }
  });

  test("Pin to top in the editor pins a clip, without marking it edited", async () => {
    const c = card(a.page, "the middle clip of three");
    await c.getByRole("button", { name: "Edit" }).click();
    await c.getByRole("checkbox", { name: "Pin to top" }).check();
    await c.getByRole("button", { name: "Save" }).click();
    for (const page of [a.page, b.page]) {
      await expect(unpinButton(page, "the middle clip of three")).toBeVisible();
      await expect.poll(() => order(page)).toEqual(["the middle clip of three", "the newest clip of three", "the oldest clip, pinned later"]);
      await expect(card(page, "the middle clip of three").locator(".edited")).toHaveCount(0);
    }
    // And unticking it there unpins.
    const d = card(b.page, "the middle clip of three");
    await d.getByRole("button", { name: "Edit" }).click();
    await expect(d.getByRole("checkbox", { name: "Pin to top" })).toBeChecked();
    await d.getByRole("checkbox", { name: "Pin to top" }).uncheck();
    await d.getByRole("button", { name: "Save" }).click();
    await expect(pinButton(a.page, "the middle clip of three")).toBeVisible();
  });

  test("a card's pin button is hidden while the card is being edited", async () => {
    const c = card(a.page, "the newest clip of three");
    await expect(pinButton(a.page, "the newest clip of three")).toBeVisible();
    await c.getByRole("button", { name: "Edit" }).click();
    await expect(c.getByRole("textbox", { name: "Text" })).toBeVisible();
    await expect(c.locator(".pinmark")).toBeHidden();
    await c.getByRole("button", { name: "Cancel" }).click();
    await expect(pinButton(a.page, "the newest clip of three")).toBeVisible();
  });
});

// While a card is being edited, its pin is hidden (lit or not): the editor's
// "Pin to top" is the one control, and unpinning there and saving isn't taken
// for another device's change.
test("while editing a pinned card, its pin is hidden and the editor's box unpins it", async () => {
  await sendText(a, "a pinned clip being edited");
  await pinButton(a.page, "a pinned clip being edited").click();
  const c = card(a.page, "a pinned clip being edited");
  await expect(unpinButton(a.page, "a pinned clip being edited")).toBeVisible();
  await c.getByRole("button", { name: "Edit" }).click();
  await expect(c.getByRole("textbox", { name: "Text" })).toBeVisible();
  await expect(c.getByRole("button", { name: UNPIN, exact: true })).toBeHidden();
  await expect(c.getByRole("button", { name: PIN, exact: true })).toBeHidden();
  const box = c.getByRole("checkbox", { name: "Pin to top" });
  await expect(box).toBeChecked();
  await box.uncheck();
  await c.getByRole("button", { name: "Save" }).click();
  await expect(pinButton(b.page, "a pinned clip being edited")).toBeVisible();
  await expect(pinButton(a.page, "a pinned clip being edited")).toBeVisible();
  await expect(a.page.getByText("Changed on another device meanwhile.", { exact: false })).toHaveCount(0);
});

test.describe("secret clips", () => {
  const SECRET = "hunter2-correct-horse-battery";

  async function sendSecret(d: Device, text: string, title?: string) {
    const btn = d.page.getByRole("button", { name: /^Secret/ });
    await btn.click();
    await expect(btn).toHaveAttribute("aria-pressed", "true");
    await expect(btn).toHaveText("Secret on");
    // What's typed is hidden too.
    await expect(d.page.getByLabel("Text to send")).toHaveCSS("-webkit-text-security", "disc");
    await expect(d.page.getByLabel("Text to send")).toHaveAttribute("placeholder", "Type or paste a secret (hidden until revealed)");
    await sendText(d, text, { title });
    // Used up: the next one isn't secret.
    await expect(btn).toHaveAttribute("aria-pressed", "false");
    await expect(d.page.getByLabel("Text to send")).not.toHaveCSS("-webkit-text-security", "disc");
  }

  test("a secret shows as dots on every device until Reveal, and Hide hides it again", async () => {
    await sendSecret(a, SECRET);
    for (const page of [a.page, b.page]) {
      const c = clips(page).first();
      await expect(c.locator(".kind")).toHaveText("Secret");
      await expect(c.getByLabel("Secret, hidden")).toHaveText("••••••••••");
      await expect(c.getByText(SECRET)).toBeHidden();
      await expect(c.locator(".foot")).toHaveText("Secret: hidden until someone taps Reveal");
    }
    const c = clips(b.page).first();
    await c.getByRole("button", { name: "Reveal" }).click();
    await expect(c.getByText(SECRET)).toBeVisible();
    await expect(c.getByLabel("Secret, hidden")).toBeHidden();
    await c.getByRole("button", { name: "Hide" }).click();
    await expect(c.getByText(SECRET)).toBeHidden();
    // Revealed on one device, still hidden on the other.
    await expect(clips(a.page).first().getByText(SECRET)).toBeHidden();
  });

  test("a revealed secret hides itself again after 30 seconds", async ({ browser }) => {
    await sendSecret(a, SECRET);
    const c3 = await Device.open(browser, { name: "Timer Watching Tablet" });
    extra.push(c3);
    await enter(c3, code);
    const c = clips(c3.page).first();
    await expect(c.getByLabel("Secret, hidden")).toBeVisible();
    await c3.page.clock.install();
    await c.getByRole("button", { name: "Reveal" }).click();
    await expect(c.getByText(SECRET)).toBeVisible();
    await c3.page.clock.runFor(29_000);
    await expect(c.getByText(SECRET)).toBeVisible();
    await c3.page.clock.runFor(1_500);
    await expect(c.getByText(SECRET)).toBeHidden();
    await expect(c.getByRole("button", { name: "Reveal" })).toBeVisible();
    await c3.close();
  });

  test("Copy copies a secret without showing it", async () => {
    await sendSecret(a, SECRET);
    const c = clips(b.page).first();
    await c.getByRole("button", { name: "Copy" }).click();
    await expect(c.getByRole("button", { name: "Copied" })).toBeVisible();
    expect(await clipboardText(b.page)).toBe(SECRET);
    await expect(c.getByText(SECRET)).toBeHidden();
  });

  test("search never finds a secret by its text, only by its title", async () => {
    await sendSecret(a, SECRET, "Router admin password");
    await sendText(a, "an ordinary clip beside the secret");
    await b.page.getByRole("button", { name: "Search the clips" }).click();
    const search = b.page.getByRole("searchbox", { name: "Search the clips" });
    await search.fill("correct-horse");
    await expect(b.page.locator("#noMatch")).toHaveText("Nothing here matches “correct-horse”.");
    await expect(clips(b.page)).toHaveCount(0);
    await search.fill("router admin");
    await expect(clips(b.page)).toHaveCount(1);
    await expect(clips(b.page).first().locator(".ctitle")).toHaveText("Router admin password");
    await search.press("Escape");
    await expect(clips(b.page)).toHaveCount(2);
  });

  test("editing makes a text clip secret, and not secret again, without marking it edited", async () => {
    await sendText(a, "a code that should have been secret 8841-2290");
    const c = card(b.page, "a code that should have been secret 8841-2290");
    await c.getByRole("button", { name: "Edit" }).click();
    await c.getByRole("checkbox", { name: "Secret" }).check();
    await c.getByRole("button", { name: "Save" }).click();
    for (const page of [a.page, b.page]) {
      const s = clips(page).first();
      await expect(s.getByLabel("Secret, hidden")).toBeVisible();
      await expect(s.getByText("8841-2290")).toBeHidden();
      await expect(s.locator(".edited")).toHaveCount(0);
    }
    const s = clips(a.page).first();
    await s.getByRole("button", { name: "Edit" }).click();
    // The editor shows the text itself, to edit.
    await expect(s.getByRole("textbox", { name: "Text" })).toHaveValue("a code that should have been secret 8841-2290");
    await s.getByRole("checkbox", { name: "Secret" }).uncheck();
    await s.getByRole("button", { name: "Save" }).click();
    await expect(card(b.page, "a code that should have been secret 8841-2290").getByText("8841-2290")).toBeVisible();
    await expect(clips(b.page).first().getByLabel("Secret, hidden")).toBeHidden();
  });
});

