// On a phone (375 × 812, touch, no keyboard), with a computer in the room:
// the page fits the screen, its compact buttons work, and a swipe steps
// through pictures.
import { test, expect, type Page } from "@playwright/test";
import { Device, newRoom, enter, sendText, settled, attach, card, clips, askDialog, remember, tapUntil, LIVE_MS, expectNothingReadableSent } from "./support/app";
import { clipboardText } from "./support/page";
import { solidPng } from "./support/files";

// The tests here run in order and share what they set up (the same devices,
// often a room): after one fails, the rest are skipped rather than run without
// what they need, so only the real failure is reported.
test.describe.configure({ mode: "serial" });

const PHONE = {
  viewport: { width: 375, height: 812 },
  deviceScaleFactor: 3,
  isMobile: true,
  hasTouch: true,
  userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
};

/** Whatever sticks out past the sides of the screen (a row of chips that scrolls sideways aside). */
const sticksOut = (page: Page) =>
  page.evaluate(() => {
    const w = document.documentElement.clientWidth;
    const out = [...document.querySelectorAll<HTMLElement>("main button, main a, main input:not([type=file]), main textarea, main label, main .card, main .clip")]
      .filter((e) => !e.closest(".senders"))
      .filter((e) => {
        const r = e.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && (r.right > w + 0.5 || r.left < -0.5);
      })
      .map((e) => e.id || e.getAttribute("aria-label") || e.textContent?.trim().slice(0, 30) || e.className);
    return { sideways: document.documentElement.scrollWidth - w, out };
  });

let phone: Device, laptop: Device, code: string;
test.beforeAll(async ({ browser }) => {
  phone = await Device.open(browser, { name: null, contextOptions: PHONE }); // named by the page's guess
  laptop = await Device.open(browser, { name: "Phone Test Laptop" });
});
test.afterAll(async () => {
  remember("Phone Test Laptop");
  await expectNothingReadableSent(phone, laptop);
  await phone.close();
  await laptop.close();
});

test("the home page fits a phone's screen", async () => {
  const { page } = phone;
  await page.goto("/");
  await expect(page.getByRole("button", { name: "New room" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Join" })).toBeInViewport();
  expect(await sticksOut(page)).toEqual({ sideways: 0, out: [] });
});

test("a room on a phone fits the screen, with Paste and Attach to hand and no keyboard hints", async () => {
  const { page } = phone;
  code = await newRoom(phone);
  // Named after the phone it's on, and asked once.
  await expect(page.locator("#namePrompt")).toContainText("Others see this device as “iPhone”.");
  await page.locator("#namePrompt").getByRole("button", { name: "Keep" }).click();
  await expect(page.locator("#namePrompt")).toBeHidden();
  // The invite: the link to share, but no QR code (it's the phone that would scan one).
  await expect(page.getByRole("textbox", { name: "Room link" })).toBeVisible();
  await expect(page.getByRole("img", { name: "QR code of the room's link" })).toBeHidden();
  const share = await page.evaluate(() => "share" in navigator);
  await expect(page.locator("#copyLink")).toHaveText(share ? "Share link" : "Copy link");
  // Paste and Attach, but no ⌘ hints.
  await expect(page.getByRole("button", { name: "Paste" })).toBeInViewport();
  // With the box empty, Paste is the main button, where Send goes; typing brings Send back.
  await expect(page.locator("#pasteBtn")).toHaveClass(/\bbtn\b/);
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeHidden();
  await page.getByLabel("Text to send").fill("x");
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeVisible();
  await expect(page.locator("#pasteBtn")).not.toHaveClass(/\bbtn\b/);
  await page.getByLabel("Text to send").fill("");
  await expect(page.getByText("Attach", { exact: true })).toBeInViewport();
  await expect(page.locator("#sendHint")).toBeHidden();
  await expect(page.locator("#tip")).toBeHidden();
  await expect(page.locator("#empty")).toContainText("Tap Paste to send what's on your clipboard, type above, or attach a photo or file.");
  expect(await sticksOut(page)).toEqual({ sideways: 0, out: [] });

  await enter(laptop, code);
  await sendText(phone, "sent from the phone, by tapping Send");
  await sendText(laptop, "sent from the laptop to the phone");
  await attach(laptop, [{ name: "laptop-picture.png", mimeType: "image/png", buffer: solidPng([90, 90, 200], 300, 200) }]);
  await settled(laptop.page);
  await expect(clips(page)).toHaveCount(3);
  // With clips, filters and the whole row of buttons by Clips: still fits.
  await expect(page.locator("#filters")).toBeVisible();
  for (const name of [/^Order: /, /^Layout: /, /^Search the clips$/, /^Export every clip$/, /^Clear all$/])
    await expect(page.getByRole("button", { name })).toBeInViewport();
  expect(await sticksOut(page)).toEqual({ sideways: 0, out: [] });
  await expect(card(laptop.page, "sent from the phone, by tapping Send").locator(".sender")).toHaveText("iPhone");
});

test("on a phone, a tap on the pin pins a clip and another unpins it, and the pin goes faint at once", async () => {
  const { page } = phone;
  const c = card(page, "sent from the phone, by tapping Send");
  const faint = await card(page, "sent from the laptop to the phone").locator(".pinmark").evaluate((e) => getComputedStyle(e).color);
  await c.locator(".pinmark").tap();
  await expect(c.locator(".pinmark")).toHaveClass(/\bon\b/);
  await expect(c.locator(".pinmark")).not.toHaveCSS("color", faint);
  await c.locator(".pinmark").tap();
  await expect(c.locator(".pinmark")).toHaveClass(/\boff\b/);
  // (Not left lit until the next tap somewhere else, as a touch's "hover" would.)
  await expect(c.locator(".pinmark")).toHaveCSS("color", faint);
});

test("on a phone, Copy, Edit and the compact Clear all button work", async () => {
  const { page } = phone;
  const c = card(page, "sent from the laptop to the phone");
  await c.getByRole("button", { name: "Copy" }).click();
  expect(await clipboardText(page)).toBe("sent from the laptop to the phone");
  // Editing on a phone doesn't open the keyboard by itself.
  await c.getByRole("button", { name: "Edit" }).click();
  const text = c.getByRole("textbox", { name: "Text" });
  await expect(text).toBeVisible();
  await expect(text).not.toBeFocused();
  await text.fill("sent from the laptop, edited on the phone");
  remember("sent from the laptop, edited on the phone");
  await c.getByRole("button", { name: "Save" }).click();
  await expect(card(laptop.page, "sent from the laptop, edited on the phone")).toBeVisible();

  const clear = page.getByRole("button", { name: "Clear all" });
  expect((await clear.boundingBox())!.width).toBeLessThanOrEqual(40); // just its icon, on a phone
  await clear.click();
  await askDialog(page).getByRole("button", { name: "Clear all" }).click();
  await expect(clips(laptop.page)).toHaveCount(0);
});

test("a swipe steps through the pictures on a phone", async () => {
  const { page } = phone;
  await attach(laptop, [
    { name: "swipe-one.png", mimeType: "image/png", buffer: solidPng([200, 50, 50], 300, 200) },
    { name: "swipe-two.png", mimeType: "image/png", buffer: solidPng([50, 200, 50], 320, 200) },
  ]);
  await settled(laptop.page);
  await expect(clips(page)).toHaveCount(2);
  await page.locator("#clips > article.clip.k-image").first().getByRole("img").tap();
  const viewer = page.getByRole("dialog", { name: "Picture" });
  await expect(viewer).toBeVisible();
  const count = page.locator("#viewerCount");
  await expect(count).toHaveText("1 of 2");

  const cdp = await phone.context.newCDPSession(page);
  const swipe = async (from: number, to: number) => {
    const box = (await page.locator("#viewerImg").boundingBox())!;
    const y = box.y + box.height / 2, x0 = box.x + box.width * from, x1 = box.x + box.width * to;
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: x0, y }] });
    for (let i = 1; i <= 6; i++) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x0 + ((x1 - x0) * i) / 6, y }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  };
  await swipe(0.9, 0.1); // to the left: the next one
  await expect(count).toHaveText("2 of 2");
  await expect(viewer).toBeVisible();
  await swipe(0.1, 0.9); // to the right: back
  await expect(count).toHaveText("1 of 2");
  await expect(viewer).toBeVisible();
  // A tap on the picture closes it.
  await page.locator("#viewerImg").tap();
  await expect(viewer).toBeHidden();
});

test("on a phone, every card's main button keeps its label, links show their site, and the header stays in sight", async () => {
  const { page } = phone;
  await sendText(laptop, "https://example.com/a/rather/long/path/to/some/page?from=e2e-phone");
  await attach(laptop, [{ name: "label-check.png", mimeType: "image/png", buffer: solidPng([90, 160, 90], 300, 200) }]);
  await attach(laptop, [{ name: "phone-report.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n% a tiny test file\n%%EOF\n") }]);
  for (let i = 1; i <= 4; i++) await sendText(laptop, `filler clip ${i}, to make the page scroll on a phone`);
  await settled(laptop.page);
  if (!(await page.locator("#clips").evaluate((e) => e.classList.contains("grid")))) await page.locator("#viewBtn").click();
  await expect(page.locator("#clips")).toHaveClass(/\bgrid\b/);
  // The main button says what it does on every card: Save and Open fold into a tap on the clip.
  const pic = page.locator("#clips > article.clip.k-image").first();
  await expect(pic.getByRole("button", { name: "Copy" })).toHaveText("Copy");
  await expect(pic.locator(".acts .save")).toBeHidden();
  const link = card(page, "https://example.com/a/rather/long/path/to/some/page?from=e2e-phone");
  await expect(link.locator("a.url .h")).toHaveText("example.com");
  await expect(link.locator("a.url")).toHaveAttribute("href", "https://example.com/a/rather/long/path/to/some/page?from=e2e-phone");
  await expect(link.getByRole("button", { name: "Copy" })).toHaveText("Copy");
  await expect(link.locator(".acts .open")).toBeHidden();
  const pdf = card(page, "phone-report.pdf");
  await expect(pdf.locator(".acts .dl")).toHaveText("Save");
  await expect(pdf.locator(".acts .view")).toBeHidden();
  await expect(pdf.getByRole("button", { name: "View phone-report.pdf" })).toBeVisible();
  expect(await sticksOut(page)).toEqual({ sideways: 0, out: [] });
  // Scrolled to the bottom, the status is still in sight.
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await expect(page.locator("#status")).toBeInViewport();
  await expect(page.locator("#statusText")).toHaveText("Live");
  // Searching: the count stays on one line.
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.getByRole("button", { name: "Search the clips" }).first().tap();
  await page.locator("#searchInput").fill("phone-report");
  await expect(page.locator("#clipCount")).toHaveText(/^1\/\d+$/);
  expect((await page.locator("#listHead h2").boundingBox())!.height).toBeLessThan(26);
  await page.locator("#searchInput").fill("");
  // Editing: the card's heading says so, instead of the title again.
  const filler = card(page, "filler clip 1, to make the page scroll on a phone");
  await tapUntil(filler.getByRole("button", { name: "Edit" }), () => expect(filler.locator(".meta .mname")).toBeHidden({ timeout: 3_000 }));
  expect(await filler.locator(".meta .mtop").evaluate((e) => getComputedStyle(e, "::before").content)).toBe('"Editing"');
  await filler.getByRole("button", { name: "Cancel" }).tap();
});

test("on a phone, a code with no room fits the screen, with no Delete room", async ({ browser }) => {
  const d = await Device.open(browser, { name: "Typo Phone", contextOptions: PHONE });
  await d.page.goto("/#room=KQF39EHMWX");
  await expect(d.page.locator("#statusText")).toHaveText("No such room", { timeout: LIVE_MS }); // (its lookup may wait at the gate)
  await expect(d.page.getByRole("button", { name: "Delete room" })).toBeHidden();
  await expect(d.page.getByRole("button", { name: /^Theme/ })).toBeInViewport();
  expect(await sticksOut(d.page)).toEqual({ sideways: 0, out: [] });
  await d.close();
});

test("on a tablet, Paste is the main button too while the box is empty", async ({ browser }) => {
  const d = await Device.open(browser, { name: "Kitchen Tablet", contextOptions: { viewport: { width: 768, height: 1024 }, isMobile: true, hasTouch: true } });
  await enter(d, code);
  await expect(d.page.locator("#pasteBtn")).toHaveClass(/\bbtn\b/);
  await expect(d.page.getByRole("button", { name: "Send", exact: true })).toBeHidden();
  await d.page.getByLabel("Text to send").fill("typed on the tablet");
  await expect(d.page.getByRole("button", { name: "Send", exact: true })).toBeVisible();
  await d.close();
});
