// A PDF's first page as its preview: drawn by pdf.js (served from the site)
// on the device sending it, sealed into the clip's details, and shown on
// every device, which never loads pdf.js or opens the PDF to show it.
import { test, expect, type Page, type Request } from "@playwright/test";
import { Device, newRoom, enter, attach, settled, card, remember, expectNothingReadableSent } from "./support/app";
import { pdf } from "./support/files";

// The tests here run in order and share what they set up (the same devices,
// often a room): after one fails, the rest are skipped rather than run without
// what they need, so only the real failure is reported.
test.describe.configure({ mode: "serial" });

let laptop: Device, phone: Device;
const all: Device[] = [];
const fetched: Record<string, string[]> = { laptop: [], phone: [] };
const RED: [number, number, number] = [214, 40, 40];
const report = pdf("Quarterly report, page one", { rgb: RED, w: 595, h: 842 }); // A4

test.beforeAll(async ({ browser }) => {
  laptop = await Device.open(browser, { name: "Preview Laptop" });
  phone = await Device.open(browser, { name: "Preview Phone" });
  all.push(laptop, phone);
  laptop.page.on("request", (r: Request) => fetched.laptop.push(r.url()));
  phone.page.on("request", (r: Request) => fetched.phone.push(r.url()));
  await enter(phone, await newRoom(laptop));
});
test.afterAll(async () => {
  await expectNothingReadableSent(...all);
  for (const d of all) await d.close();
});

// The colour at a point of a picture, as fractions of its width and height.
const colourAt = (page: Page, img: import("@playwright/test").Locator, fx: number, fy: number) =>
  img.evaluate(async (e: HTMLImageElement, [fx, fy]) => {
    await e.decode();
    const c = document.createElement("canvas");
    c.width = e.naturalWidth;
    c.height = e.naturalHeight;
    const g = c.getContext("2d")!;
    g.drawImage(e, 0, 0);
    return [...g.getImageData(Math.floor(c.width * fx), Math.floor(c.height * fy), 1, 1).data.slice(0, 3)];
  }, [fx, fy] as const);
const near = (a: number[], b: number[]) => a.every((v, i) => Math.abs(v - b[i]) < 40);

test("a PDF shows its first page, on the sender's card and everyone else's", async () => {
  await attach(laptop, [{ name: "quarterly-report.pdf", mimeType: "application/pdf", buffer: report }]);
  await settled(laptop.page);
  for (const d of [laptop, phone]) {
    const thumb = card(d.page, "quarterly-report.pdf").locator("img.pthumb");
    await expect(thumb).toBeVisible();
    await expect(thumb).toHaveAttribute("src", /^data:image\/(webp|jpeg);base64,/);
    // It's that page: the red band across its top, white under it.
    expect(near(await colourAt(d.page, thumb, 0.5, 0.08), RED)).toBe(true);
    expect(near(await colourAt(d.page, thumb, 0.95, 0.5), [255, 255, 255])).toBe(true);
    // A tall page is cut to 1.5 times its width.
    const [w, h] = await thumb.evaluate((e: HTMLImageElement) => [e.naturalWidth, e.naturalHeight]);
    expect(w).toBeGreaterThanOrEqual(220);
    expect(h).toBeLessThanOrEqual(w * 1.5 + 1);
  }
  // pdf.js came from this site, and only to the device that sent the PDF.
  const lib = (urls: string[]) => urls.filter((u) => /\/pdfjs\//.test(u));
  expect(lib(fetched.laptop).length).toBeGreaterThan(0);
  expect(lib(fetched.laptop).every((u) => u.startsWith("http://localhost:8790/pdfjs/"))).toBe(true);
  expect(lib(fetched.phone)).toEqual([]);
});

test("tapping the preview opens the PDF, as View does", async () => {
  const c = card(phone.page, "quarterly-report.pdf");
  const [tab] = await Promise.all([phone.context.waitForEvent("page"), c.locator(".file").click()]);
  await expect.poll(() => tab.evaluate(() => document.contentType)).toBe("application/pdf");
  await tab.close();
});

test("in the list, a small page beside the name", async () => {
  // (The layout button steps through the layouts: to the list.)
  await expect(async () => {
    if (/grid/.test((await phone.page.locator("#clips").getAttribute("class")) ?? "")) await phone.page.locator("#viewBtn").click();
    await expect(phone.page.locator("#clips")).not.toHaveClass(/grid/, { timeout: 500 });
  }).toPass({ timeout: 10_000 });
  const thumb = card(phone.page, "quarterly-report.pdf").locator("img.pthumb");
  await expect(thumb).toBeVisible();
  const box = (await thumb.boundingBox())!;
  expect(box.width).toBeLessThan(60);
});

test("given a title, it keeps its preview", async () => {
  const c = card(laptop.page, "quarterly-report.pdf");
  await c.getByRole("button", { name: "Edit" }).click();
  const title = c.getByRole("textbox", { name: "Title" });
  await title.fill("Third quarter");
  remember("Third quarter");
  await title.press("Enter");
  const titled = card(phone.page, "Third quarter");
  await expect(titled.locator(".ctitle")).toHaveText("Third quarter");
  await expect(titled.locator("img.pthumb")).toBeVisible();
  expect(near(await colourAt(phone.page, titled.locator("img.pthumb"), 0.5, 0.08), RED)).toBe(true);
});

test("a PDF that can't be read goes as before, with the file icon", async () => {
  await attach(laptop, [{ name: "broken.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n% not really a PDF\n%%EOF\n") }]);
  await settled(laptop.page);
  const c = card(phone.page, "broken.pdf");
  await expect(c).toBeVisible();
  await expect(c.locator("img.pthumb")).toHaveCount(0);
  await expect(c.locator(".file svg.i")).toBeVisible();
});
