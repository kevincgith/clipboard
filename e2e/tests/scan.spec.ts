// Joining by scanning a room's QR code: with the browser's own reader
// (BarcodeDetector) where it has one, else the page's (readQR). The camera
// is stood in for by a canvas drawing the QR code from another device's
// Invite: getUserMedia gives that canvas's stream.
import { test, expect, type BrowserContext } from "@playwright/test";
import { Device, newRoom, live, codeOf, expectNothingReadableSent } from "./support/app";

// The tests here run in order and share what they set up (the same devices,
// often a room): after one fails, the rest are skipped rather than run without
// what they need, so only the real failure is reported.
test.describe.configure({ mode: "serial" });

/** This context's camera shows `png` (a data URL) turned `turn` degrees, or a blank white picture. */
async function fakeCamera(context: BrowserContext, png: string | null, turn = 0) {
  await context.addInitScript(([src, turn]) => {
    const img = new Image();
    if (src) img.src = src;
    navigator.mediaDevices.getUserMedia = async () => {
      if (src) await img.decode().catch(() => {});
      const canvas = Object.assign(document.createElement("canvas"), { width: 640, height: 480 });
      const g = canvas.getContext("2d")!;
      const draw = () => {
        g.fillStyle = "#fff";
        g.fillRect(0, 0, 640, 480);
        if (!src || !img.naturalWidth) return;
        g.save();
        g.translate(320, 240);
        g.rotate((turn * Math.PI) / 180);
        g.drawImage(img, -150, -150, 300, 300);
        g.restore();
      };
      draw();
      setInterval(draw, 100);
      const stream = canvas.captureStream(10);
      (window as unknown as { __camera: MediaStream }).__camera = stream;
      return stream;
    };
  }, [png, turn] as const);
}
/** The browser's own QR reader taken away, as in Safari or Firefox. */
const noReader = (context: BrowserContext) =>
  context.addInitScript(() => { delete (window as unknown as { BarcodeDetector?: unknown }).BarcodeDetector; });
const cameraOn = (d: Device) =>
  d.page.evaluate(() => (window as unknown as { __camera?: MediaStream }).__camera?.getTracks().some((t) => t.readyState === "live") ?? false);

let host: Device, code: string, qr: string;
const all: Device[] = [];
let canRead = false; // (this Chrome has a reader of its own)

test.beforeAll(async ({ browser }) => {
  host = await Device.open(browser, { name: "Scan Host Laptop" });
  all.push(host);
  await host.page.goto("/");
  canRead = await host.page.evaluate(async () =>
    "BarcodeDetector" in window && (await (window as any).BarcodeDetector.getSupportedFormats()).includes("qr_code"));
  code = await newRoom(host);
  // The QR code on the host's Invite, as a picture.
  const shot = await host.page.getByRole("img", { name: "QR code of the room's link" }).screenshot();
  qr = "data:image/png;base64," + shot.toString("base64");
});
test.afterAll(async () => {
  await expectNothingReadableSent(...all);
  for (const d of all) await d.close();
});

test("Scan reads a room's QR code with the camera and opens the room", async ({ browser }) => {
  test.skip(!canRead, "this Chrome has no QR reader of its own: see the page's own, next");
  const d = await Device.open(browser, { name: "Scanning Phone Camera" });
  all.push(d);
  await fakeCamera(d.context, qr);
  await d.page.goto("/");
  const scan = d.page.getByRole("button", { name: "Scan a room's QR code" });
  await expect(scan).toBeVisible();
  await scan.click();
  await live(d.page);
  expect(codeOf(d.page)).toBe(code);
  await expect(d.page.getByRole("dialog", { name: "Scan a QR code" })).toBeHidden();
  // The camera is let go once it has read the code.
  expect(await cameraOn(d)).toBe(false);
  await expect(host.page.locator("#devices .chip:not(.me)")).toHaveText(["Scanning Phone Camera"]);
});

test("where the browser has no QR reader, the page's own reads it, even turned", async ({ browser }) => {
  const d = await Device.open(browser, { name: "Safari Like Phone" });
  all.push(d);
  await noReader(d.context);
  await fakeCamera(d.context, qr, 25);
  await d.page.goto("/");
  expect(await d.page.evaluate(() => "BarcodeDetector" in window)).toBe(false);
  await d.page.getByRole("button", { name: "Scan a room's QR code" }).click();
  await live(d.page);
  expect(codeOf(d.page)).toBe(code);
  await expect(d.page.getByRole("dialog", { name: "Scan a QR code" })).toBeHidden();
  expect(await cameraOn(d)).toBe(false);
  await expect(host.page.locator("#devices .chip:not(.me)")).toContainText(["Safari Like Phone"]);
});

test("the scanner waits for a QR code, and Close stops the camera", async ({ browser }) => {
  const d = await Device.open(browser, { name: "Scanning Nothing Phone" });
  all.push(d);
  await fakeCamera(d.context, null);
  await d.page.goto("/");
  await d.page.getByRole("button", { name: "Scan a room's QR code" }).click();
  const dlg = d.page.getByRole("dialog", { name: "Scan a QR code" });
  await expect(dlg).toBeVisible();
  await expect(dlg).toContainText("Point the camera at a room's QR code");
  await expect.poll(() => d.page.locator("#scanVideo").evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(2);
  expect(await cameraOn(d)).toBe(true);
  await dlg.getByRole("button", { name: "Close" }).click();
  await expect(dlg).toBeHidden();
  expect(await cameraOn(d)).toBe(false);
  await expect(d.page.locator("#home")).toBeVisible();
  expect(d.connections).toBe(0);
});

test("Scan is there without the browser's QR reader; only with no camera at all, it isn't", async ({ browser }) => {
  const d0 = await Device.open(browser, { name: "No Reader Browser" });
  await noReader(d0.context);
  await d0.page.goto("/");
  await expect(d0.page.getByRole("button", { name: "Scan a room's QR code" })).toBeVisible();
  await d0.close();
  for (const phone of [false, true]) {
    const d = await Device.open(browser, {
      name: "No Camera Browser",
      contextOptions: phone ? { viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true } : {},
    });
    await noReader(d.context);
    await d.context.addInitScript(() => { Object.defineProperty(navigator.mediaDevices, "getUserMedia", { value: undefined }); });
    await d.page.goto("/");
    await expect(d.page.getByRole("button", { name: "New room" })).toBeVisible();
    await expect(d.page.getByRole("button", { name: "Scan a room's QR code" })).toBeHidden();
    // On a phone, it says to use the camera app instead.
    if (phone) await expect(d.page.getByText("Or point your phone's camera app at the room's QR code.")).toBeVisible();
    else await expect(d.page.getByText("Or point your phone's camera app at the room's QR code.")).toBeHidden();
    await d.close();
  }
});
