// Joining by scanning a room's QR code (BarcodeDetector, read in the page).
// The camera is stood in for by a canvas drawing the QR code from another
// device's Invite: getUserMedia gives that canvas's stream.
import { test, expect, type BrowserContext } from "@playwright/test";
import { Device, newRoom, live, codeOf, expectNothingReadableSent } from "./support/app";

/** This context's camera shows `png` (a data URL), or a blank white picture. */
async function fakeCamera(context: BrowserContext, png: string | null) {
  await context.addInitScript((src) => {
    const img = new Image();
    if (src) img.src = src;
    navigator.mediaDevices.getUserMedia = async () => {
      if (src) await img.decode().catch(() => {});
      const canvas = Object.assign(document.createElement("canvas"), { width: 640, height: 480 });
      const g = canvas.getContext("2d")!;
      const draw = () => {
        g.fillStyle = "#fff";
        g.fillRect(0, 0, 640, 480);
        if (src && img.naturalWidth) g.drawImage(img, 170, 90, 300, 300);
      };
      draw();
      setInterval(draw, 100);
      const stream = canvas.captureStream(10);
      (window as unknown as { __camera: MediaStream }).__camera = stream;
      return stream;
    };
  }, png);
}
const cameraOn = (d: Device) =>
  d.page.evaluate(() => (window as unknown as { __camera?: MediaStream }).__camera?.getTracks().some((t) => t.readyState === "live") ?? false);

let host: Device, code: string, qr: string;
const all: Device[] = [];
let canRead = false;

test.beforeAll(async ({ browser }) => {
  host = await Device.open(browser, { name: "Scan Host Laptop" });
  all.push(host);
  await host.page.goto("/");
  canRead = await host.page.evaluate(async () =>
    "BarcodeDetector" in window && (await (window as any).BarcodeDetector.getSupportedFormats()).includes("qr_code"));
  if (!canRead) return;
  code = await newRoom(host);
  // The QR code on the host's Invite, as a picture.
  const shot = await host.page.getByRole("img", { name: "QR code of the room's link" }).screenshot();
  qr = "data:image/png;base64," + shot.toString("base64");
});
test.afterAll(async () => {
  if (canRead) await expectNothingReadableSent(...all);
  for (const d of all) await d.close();
});

test("Scan reads a room's QR code with the camera and opens the room", async ({ browser }) => {
  test.skip(!canRead, "this Chrome can't read QR codes: see the next test");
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

test("the scanner waits for a QR code, and Close stops the camera", async ({ browser }) => {
  test.skip(!canRead, "this Chrome can't read QR codes: see the next test");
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

test("where the browser can't read QR codes, there's no Scan button", async ({ browser }) => {
  for (const phone of [false, true]) {
    const d = await Device.open(browser, {
      name: "No Scanner Browser",
      contextOptions: phone ? { viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true } : {},
    });
    await d.context.addInitScript(() => { delete (window as unknown as { BarcodeDetector?: unknown }).BarcodeDetector; });
    await d.page.goto("/");
    await expect(d.page.getByRole("button", { name: "New room" })).toBeVisible();
    await expect(d.page.getByRole("button", { name: "Scan a room's QR code" })).toBeHidden();
    // On a phone, it says to use the camera app instead.
    if (phone) await expect(d.page.getByText("Or point your phone's camera app at the room's QR code.")).toBeVisible();
    else await expect(d.page.getByText("Or point your phone's camera app at the room's QR code.")).toBeHidden();
    await d.close();
  }
});
