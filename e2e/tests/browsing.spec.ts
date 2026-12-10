// Finding and looking through clips: search (the magnifier or "/", Escape),
// the kind and sender chips, the order and layout buttons (which stay where
// they are on screen), a long text opened in place with its Less bar, and the
// picture viewer.
import { test, expect, type Page, type Locator } from "@playwright/test";
import { Device, newRoom, enter, sendText, settled, attach, clearRoom, deleteClip, card, clips, toast, expectNothingReadableSent } from "./support/app";
import { solidPng } from "./support/files";

// The tests here run in order and share what they set up (the same devices,
// often a room): after one fails, the rest are skipped rather than run without
// what they need, so only the real failure is reported.
test.describe.configure({ mode: "serial" });

let a: Device, b: Device;
test.beforeAll(async ({ browser }) => {
  a = await Device.open(browser, { name: "Kitchen Laptop" });
  b = await Device.open(browser, { name: "Study Desktop" });
  const code = await newRoom(a);
  await enter(b, code);
});
test.beforeEach(async () => {
  await clearRoom(a, b);
  // Each device starts with the page's own defaults: newest first, the grid.
  for (const d of [a, b]) await d.page.evaluate(() => { localStorage.removeItem("clipboard.sort"); localStorage.removeItem("clipboard.view"); });
  for (const d of [a, b]) await d.page.reload();
  for (const d of [a, b]) await expect(d.page.locator("#statusText")).toHaveText("Live", { timeout: 120_000 });
});
test.afterAll(async () => {
  await expectNothingReadableSent(a, b);
  await a.close();
  await b.close();
});

const PICTURES = [
  { name: "red-tile.png", mimeType: "image/png", buffer: solidPng([220, 30, 30], 60, 40) },
  { name: "green-tile.png", mimeType: "image/png", buffer: solidPng([30, 200, 60], 70, 40) },
  { name: "blue-tile.png", mimeType: "image/png", buffer: solidPng([30, 60, 220], 80, 40) },
];
/** Two texts, a file and three pictures, from both devices: A first. */
async function seed() {
  await sendText(a, "alpha grocery list: eggs, milk, bread", { title: "Shopping for the weekend" });
  await sendText(b, "beta meeting agenda for Monday morning");
  await attach(a, [{ name: "budget-2026.csv", mimeType: "text/csv", buffer: Buffer.from("month,amount\nJanuary,1200\n") }]);
  await settled(a.page);
  await attach(b, PICTURES);
  await settled(b.page);
  for (const d of [a, b]) await expect(clips(d.page)).toHaveCount(6);
}
const shownKinds = (page: Page) => clips(page).evaluateAll((els) => els.map((e) => [...e.classList].find((c) => c.startsWith("k-"))!.slice(2)));
const chip = (page: Page, name: RegExp) => page.locator("#senders").getByRole("button", { name });
/** Where a button is on screen (its top, in the viewport). */
const topOf = (l: Locator) => l.evaluate((e) => e.getBoundingClientRect().top);
/** Scrolls so `l` is `y` pixels from the top of the window. */
const scrollTo = (l: Locator, y: number) => l.evaluate((e, y) => window.scrollBy({ top: e.getBoundingClientRect().top - y, behavior: "instant" }), y);

test.describe("search", () => {
  test.beforeEach(seed);

  test("finds clips by title, text, file name and sender, and says when nothing matches", async () => {
    const { page } = b;
    await page.getByRole("button", { name: "Search the clips" }).click();
    const box = page.getByRole("searchbox", { name: "Search the clips" });
    await expect(box).toBeFocused();
    await expect(page.getByRole("button", { name: "Search the clips" })).toHaveAttribute("aria-pressed", "true");
    const count = page.locator("#clipCount");

    await box.fill("weekend"); // a title
    await expect(clips(page)).toHaveCount(1);
    await expect(count).toHaveText("1 of 6");
    await box.fill("AGENDA"); // text, in any case
    await expect(clips(page)).toHaveCount(1);
    await expect(clips(page).first()).toContainText("beta meeting agenda");
    await box.fill("budget-2026"); // a file name
    await expect(clips(page)).toHaveCount(1);
    await expect(clips(page).first()).toContainText("budget-2026.csv");
    await box.fill("kitchen"); // who sent it
    await expect(clips(page)).toHaveCount(2);
    await box.fill("you"); // this device's own
    await expect(clips(page)).toHaveCount(4);
    await expect(count).toHaveText("4 of 6");
    await box.fill("tile.png");
    await expect(clips(page)).toHaveCount(3);

    await box.fill("nothing like this anywhere");
    await expect(clips(page)).toHaveCount(0);
    await expect(page.locator("#noMatch")).toHaveText("Nothing here matches “nothing like this anywhere”.");
    // The magnifier again closes it, and shows everything.
    await page.getByRole("button", { name: "Search the clips" }).click();
    await expect(box).toBeHidden();
    await expect(clips(page)).toHaveCount(6);
    await expect(count).toHaveText("6");
  });

  test('"/" opens search from anywhere on the page, and Escape clears and closes it', async () => {
    const { page } = b;
    await page.locator("#clips").click({ position: { x: 2, y: 2 } });
    await page.keyboard.press("/");
    const box = page.getByRole("searchbox", { name: "Search the clips" });
    await expect(box).toBeFocused();
    await box.pressSequentially("grocery");
    await expect(clips(page)).toHaveCount(1);
    await box.press("Escape");
    await expect(box).toBeHidden();
    await expect(clips(page)).toHaveCount(6);
    await expect(page.getByRole("button", { name: "Search the clips" })).toBeFocused();
    // "/" typed into a text box is just a "/".
    await page.getByLabel("Text to send").fill("");
    await page.getByLabel("Text to send").press("/");
    await expect(page.getByLabel("Text to send")).toHaveValue("/");
    await expect(box).toBeHidden();
    await page.getByLabel("Text to send").fill("");
  });
});

test.describe("filter chips", () => {
  test.beforeEach(seed);

  test("the Text, Pictures and Files chips show only that kind", async () => {
    const { page } = a;
    const text = chip(page, /^Text\s*2$/), pics = chip(page, /^Pictures\s*3$/), files = chip(page, /^Files\s*1$/);
    await expect(text).toBeVisible();
    await expect(files).toBeVisible();
    await pics.click();
    await expect(pics).toHaveAttribute("aria-pressed", "true");
    expect(await shownKinds(page)).toEqual(["image", "image", "image"]);
    await expect(page.locator("#clipCount")).toHaveText("3 of 6");
    await files.click();
    expect(await shownKinds(page)).toEqual(["file"]);
    await expect(pics).toHaveAttribute("aria-pressed", "false");
    // Tapped again: every kind.
    await files.click();
    await expect(clips(page)).toHaveCount(6);
  });

  test("a chip per sender shows only that device's clips", async () => {
    const { page } = a;
    const everyone = chip(page, /^Everyone\s*6$/), mine = chip(page, /^You\s*2$/), theirs = chip(page, /^Study Desktop\s*4$/);
    await expect(everyone).toHaveAttribute("aria-pressed", "true");
    await theirs.click();
    await expect(theirs).toHaveAttribute("aria-pressed", "true");
    await expect(clips(page)).toHaveCount(4);
    for (const s of await clips(page).locator(".sender").allTextContents()) expect(s).toBe("Study Desktop");
    // With a kind too.
    await chip(page, /^Text\s*2$/).click();
    await expect(clips(page)).toHaveCount(1);
    await expect(page.locator("#noMatch")).toBeHidden();
    await mine.click();
    await expect(clips(page)).toHaveCount(1);
    await expect(clips(page).first()).toContainText("alpha grocery list");
    await everyone.click();
    await chip(page, /^Text\s*2$/).click();
    await expect(clips(page)).toHaveCount(6);
  });
});

test.describe("order and layout", () => {
  test.beforeEach(seed);

  test("the order button steps Newest first, Oldest first, By sender, and stays where it was on screen", async () => {
    const { page } = a;
    await page.setViewportSize({ width: 1280, height: 600 });
    const sort = page.locator("#sortBtn");
    const texts = () => clips(page).locator(".txt").allTextContents();
    await expect(sort).toHaveAccessibleName("Order: Newest first. Change it");
    expect(await shownKinds(page)).toEqual(["image", "image", "image", "file", "text", "text"]);

    await scrollTo(sort, 200);
    const y = await topOf(sort);
    expect(Math.round(y)).toBe(200); // (scrolled: the page is long enough to move)
    await sort.click();
    await expect(sort).toHaveAccessibleName("Order: Oldest first. Change it");
    await expect(page.locator("#btip")).toHaveText("Oldest first"); // (just under the button)
    expect(await shownKinds(page)).toEqual(["text", "text", "file", "image", "image", "image"]);
    expect(Math.abs((await topOf(sort)) - y)).toBeLessThan(1);

    await sort.click();
    await expect(sort).toHaveAccessibleName("Order: By sender. Change it");
    // This device sent first, so its clips come first (newest first within).
    expect(await clips(page).locator(".sender").allTextContents()).toEqual(["You", "You", "Study Desktop", "Study Desktop", "Study Desktop", "Study Desktop"]);
    expect(await texts()).toEqual(["alpha grocery list: eggs, milk, bread", "beta meeting agenda for Monday morning"]);
    expect(Math.abs((await topOf(sort)) - y)).toBeLessThan(1);
    // A heading over each sender's clips, with how many.
    const heads = page.getByRole("heading", { level: 3 });
    await expect(heads).toHaveText([/^You\s*2$/, /^Study Desktop\s*4$/]);

    // Kept on this device.
    await page.reload();
    await expect(page.locator("#sortBtn")).toHaveAccessibleName("Order: By sender. Change it");
    await expect(clips(page)).toHaveCount(6);
    await page.locator("#sortBtn").click();
    await expect(page.locator("#sortBtn")).toHaveAccessibleName("Order: Newest first. Change it");
    // The other device keeps its own.
    await expect(b.page.locator("#sortBtn")).toHaveAccessibleName("Order: Newest first. Change it");
    await page.setViewportSize({ width: 1280, height: 900 });
  });

  test("with pictures, the layout button steps Grid, Grid with pictures filling, List, and stays where it was", async () => {
    const { page } = a;
    await page.setViewportSize({ width: 1280, height: 600 });
    const view = page.locator("#viewBtn"), list = page.locator("#clips");
    await expect(view).toHaveAccessibleName("Layout: Grid, whole pictures. Change it");
    await expect(list).toHaveClass(/\bgrid\b/);
    await expect(list).not.toHaveClass(/\bfill\b/);

    await scrollTo(view, 200);
    const y = await topOf(view);
    expect(Math.round(y)).toBe(200);
    await view.click();
    await expect(view).toHaveAccessibleName("Layout: Grid, pictures fill their cards. Change it");
    await expect(page.locator("#btip")).toHaveText("Grid, pictures fill their cards");
    await expect(list).toHaveClass(/\bgrid\b.*\bfill\b|\bfill\b.*\bgrid\b/);
    expect(Math.abs((await topOf(view)) - y)).toBeLessThan(1);

    await view.click();
    await expect(view).toHaveAccessibleName("Layout: List. Change it");
    await expect(list).not.toHaveClass(/\bgrid\b/);
    expect(Math.abs((await topOf(view)) - y)).toBeLessThan(1);
    // In the list each clip is the whole width.
    const widths = await clips(page).evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().width)));
    expect(new Set(widths).size).toBe(1);

    await view.click();
    await expect(view).toHaveAccessibleName("Layout: Grid, whole pictures. Change it");
    expect(Math.abs((await topOf(view)) - y)).toBeLessThan(1);
    await page.setViewportSize({ width: 1280, height: 900 });
  });

  test("without pictures, the layout button goes straight from Grid to List", async () => {
    await clearRoom(a, b);
    for (const t of ["only text here, one", "only text here, two", "only text here, three"]) await sendText(a, t);
    const view = a.page.locator("#viewBtn");
    await expect(view).toHaveAccessibleName("Layout: Grid, whole pictures. Change it");
    await view.click();
    await expect(view).toHaveAccessibleName("Layout: List. Change it");
    await expect(a.page.locator("#btip")).toHaveText("List");
    await view.click();
    await expect(view).toHaveAccessibleName("Layout: Grid, whole pictures. Change it");
    // A picture arrives: the fill step is back.
    await attach(b, [PICTURES[0]]);
    await expect(clips(a.page)).toHaveCount(4);
    await view.click();
    await expect(view).toHaveAccessibleName("Layout: Grid, pictures fill their cards. Change it");
  });
});

test("a long text opens in place in the grid, with a Less bar that stays in sight, and closes", async () => {
  const lines = Array.from({ length: 60 }, (_, i) => `line ${i + 1} of a long note about the e2e tests`);
  await sendText(a, lines.join("\n"));
  await sendText(a, "a short clip after the long one");
  const { page } = b;
  await page.setViewportSize({ width: 1280, height: 600 });
  const c = card(page, "line 1 of a long note");
  const less = c.getByRole("button", { name: "Less" });
  await expect(less).toBeHidden();
  const narrow = (await c.boundingBox())!.width;

  await c.locator(".body").click();
  await expect(c).toHaveClass(/\bopen\b/);
  await expect(less).toBeVisible();
  // Opened, it takes the grid's whole width, and shows all of it.
  expect((await c.boundingBox())!.width).toBeGreaterThan(narrow * 2);
  await expect(c.getByText("line 60 of a long note")).toBeVisible();
  // Scrolled so the card's top is well off the screen, its bar is still in sight.
  await c.evaluate((e) => window.scrollTo({ top: e.getBoundingClientRect().top + window.scrollY + 300, behavior: "instant" }));
  expect((await c.boundingBox())!.y).toBeLessThan(0);
  await expect(less).toBeInViewport();
  await less.click();
  await expect(c).not.toHaveClass(/\bopen\b/);
  await expect(less).toBeHidden();
  await expect(c).toBeInViewport();

  // From the keyboard: Enter on the text opens it.
  await c.locator(".body").focus();
  await page.keyboard.press("Enter");
  await expect(c).toHaveClass(/\bopen\b/);
  await page.keyboard.press("Enter");
  await expect(c).not.toHaveClass(/\bopen\b/);

  // In the list it's folded, with Show all.
  await page.locator("#viewBtn").click();
  await expect(page.locator("#viewBtn")).toHaveAccessibleName("Layout: List. Change it");
  const txt = c.locator(".txt");
  await expect(txt).toHaveClass(/\bfolded\b/);
  const folded = (await txt.boundingBox())!.height;
  await c.getByRole("button", { name: "Show all" }).click();
  await expect(c.getByRole("button", { name: "Show less" })).toBeVisible();
  await expect(txt).not.toHaveClass(/\bfolded\b/);
  expect((await txt.boundingBox())!.height).toBeGreaterThan(folded * 2);
  await c.getByRole("button", { name: "Show less" }).click();
  await expect(c.getByRole("button", { name: "Show all" })).toBeVisible();
  await expect(txt).toHaveClass(/\bfolded\b/);
  await page.setViewportSize({ width: 1280, height: 900 });
});

test("the picture viewer steps through the pictures with its arrows and the arrow keys, and closes", async () => {
  await attach(b, PICTURES);
  await settled(b.page);
  const { page } = a;
  await expect(clips(page)).toHaveCount(3);
  // Newest first: blue, green, red.
  await page.locator("#clips > article.clip.k-image").first().getByRole("img").click();
  const viewer = page.getByRole("dialog", { name: "Picture" });
  await expect(viewer).toBeVisible();
  const img = page.locator("#viewerImg"), count = page.locator("#viewerCount");
  const width = () => img.evaluate((e: HTMLImageElement) => e.naturalWidth);
  const prev = viewer.getByRole("button", { name: "Previous picture" }), next = viewer.getByRole("button", { name: "Next picture" });
  await expect(count).toHaveText("1 of 3");
  await expect.poll(width).toBe(80);
  await expect(prev).toBeDisabled();
  await expect(viewer.getByRole("link", { name: "Save" })).toHaveAttribute("download", "blue-tile.png");
  // A small picture has no Full size.
  await expect(viewer.getByRole("button", { name: "Full size" })).toBeHidden();

  // The arrows and the bar stay where they are from one picture to the next.
  const spots = () => Promise.all([prev, next, viewer.getByRole("button", { name: "Close" })].map((l) => l.evaluate((e) => { const r = e.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top)]; })));
  const first = await spots();
  await next.click();
  await expect(count).toHaveText("2 of 3");
  await expect.poll(width).toBe(70);
  expect(await spots()).toEqual(first);
  await page.keyboard.press("ArrowRight");
  await expect(count).toHaveText("3 of 3");
  await expect.poll(width).toBe(60);
  await expect(next).toBeDisabled();
  await page.keyboard.press("ArrowLeft");
  await expect(count).toHaveText("2 of 3");

  await page.keyboard.press("ArrowRight");
  await expect(count).toHaveText("3 of 3");
  // (A swipe, a touch gesture, is tested on the phone: see phone.spec.ts.)

  await viewer.getByRole("button", { name: "Copy" }).click();
  await expect(viewer.getByRole("button", { name: "Copied" })).toBeVisible();

  await viewer.getByRole("button", { name: "Close" }).click();
  await expect(viewer).toBeHidden();
  // Escape closes it too.
  await page.locator("#clips > article.clip.k-image").nth(1).getByRole("img").click();
  await expect(count).toHaveText("2 of 3");
  await page.keyboard.press("Escape");
  await expect(viewer).toBeHidden();
});


test("the picture viewer closes when the picture is deleted on another device", async () => {
  await attach(b, [PICTURES[1]]);
  const { page } = a;
  await page.locator("#clips > article.clip.k-image").getByRole("img").click();
  const viewer = page.getByRole("dialog", { name: "Picture" });
  await expect(viewer).toBeVisible();
  await deleteClip(b.page, b.page.locator("#clips > article.clip.k-image"));
  await expect(viewer).toBeHidden();
  await expect(clips(page)).toHaveCount(0);
});
