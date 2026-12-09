// Small things done in the page: the browser's clipboard, dropping files,
// downloads, and pressing a picture.
import fs from "node:fs";
import type { Page } from "@playwright/test";

/** Puts text on the browser's clipboard (Chrome under test keeps its own, apart from the computer's). */
export async function putText(page: Page, text: string) {
  await page.bringToFront();
  await page.evaluate((t) => navigator.clipboard.writeText(t), text);
}
/** Puts a PNG on the browser's clipboard. */
export async function putPng(page: Page, png: Buffer) {
  await page.bringToFront();
  await page.evaluate(async (b64) => {
    const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
    await navigator.clipboard.write([new ClipboardItem({ "image/png": new Blob([bytes], { type: "image/png" }) })]);
  }, png.toString("base64"));
}
/** The types on the browser's clipboard. */
export async function clipboardTypes(page: Page): Promise<string[]> {
  await page.bringToFront();
  return page.evaluate(async () => (await navigator.clipboard.read()).flatMap((i) => [...i.types]));
}
export async function clipboardText(page: Page): Promise<string> {
  await page.bringToFront();
  return page.evaluate(() => navigator.clipboard.readText());
}

type DropFile = { name: string; mimeType: string; buffer: Buffer };
/** Starts dragging files over the page (the "Drop to send" cover shows). */
export async function dragFilesOver(page: Page, files: DropFile[]) {
  await page.evaluate((list) => {
    const dt = new DataTransfer();
    for (const f of list) dt.items.add(new File([Uint8Array.from(atob(f.b64), (ch) => ch.charCodeAt(0))], f.name, { type: f.type }));
    (window as unknown as { __drag: DataTransfer }).__drag = dt;
    document.body.dispatchEvent(new DragEvent("dragenter", { dataTransfer: dt, bubbles: true, cancelable: true }));
    document.body.dispatchEvent(new DragEvent("dragover", { dataTransfer: dt, bubbles: true, cancelable: true }));
  }, files.map((f) => ({ name: f.name, type: f.mimeType, b64: f.buffer.toString("base64") })));
}
/** Drops what's being dragged. */
export async function dropFiles(page: Page) {
  await page.evaluate(() => {
    const dt = (window as unknown as { __drag: DataTransfer }).__drag;
    document.body.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
}

/** What a click downloads: its name and bytes. */
export async function download(page: Page, click: () => Promise<unknown>): Promise<{ name: string; bytes: Buffer }> {
  const [dl] = await Promise.all([page.waitForEvent("download"), click()]);
  return { name: dl.suggestedFilename(), bytes: fs.readFileSync(await dl.path()) };
}
