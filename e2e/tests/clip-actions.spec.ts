// What can be done to a clip: Copy, Download, View (PDF), Open (a link),
// Edit (text and titles; files renamed), Delete (second tap), Clear all.
import { test, expect } from "@playwright/test";
import { Device, newRoom, enter, sendText, settled, attach, clearRoom, deleteClip, card, clips, toast, askDialog, remember, expectNothingReadableSent } from "./support/app";
import { clipboardText, clipboardTypes, download } from "./support/page";
import { solidPng, noisyPng, pdf } from "./support/files";
import crypto from "node:crypto";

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
});
test.afterAll(async () => {
  await expectNothingReadableSent(a, b);
  await a.close();
  await b.close();
});

test("Copy puts a text clip on this device's clipboard", async () => {
  await sendText(a, "the text to copy on the other device");
  const c = card(b.page, "the text to copy on the other device");
  await c.getByRole("button", { name: "Copy" }).click();
  await expect(c.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await clipboardText(b.page)).toBe("the text to copy on the other device");
  // It goes back to Copy after a moment.
  await expect(c.getByRole("button", { name: "Copy" })).toBeVisible();
});

test("Copy puts a picture on the clipboard as a PNG", async () => {
  await attach(a, [{ name: "green-square.png", mimeType: "image/png", buffer: solidPng([20, 180, 60]) }]);
  await settled(a.page);
  const c = b.page.locator("#clips > article.clip.k-image");
  await c.getByRole("button", { name: "Copy" }).click();
  await expect(c.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await clipboardTypes(b.page)).toContain("image/png");
});

test("Download saves a file under its own name, decrypted on the device", async () => {
  const bytes = crypto.randomBytes(48 * 1024);
  await attach(a, [{ name: "random-data.bin", mimeType: "application/octet-stream", buffer: bytes }]);
  await settled(a.page);
  const c = card(b.page, "random-data.bin");
  await expect(c).toContainText("48 KB · BIN file");
  const got = await download(b.page, () => c.getByRole("button", { name: "Save", exact: true }).click());
  expect(got.name).toBe("random-data.bin");
  expect(got.bytes.equals(bytes)).toBe(true);
  // A file that isn't a PDF has no View.
  await expect(c.getByRole("button", { name: "View the PDF" })).toHaveCount(0);
});

test("View opens a PDF in a new tab, from a blob on the device", async () => {
  const doc = pdf("Quarterly figures for the e2e test");
  await attach(a, [{ name: "quarterly-figures.pdf", mimeType: "application/pdf", buffer: doc }]);
  await settled(a.page);
  const c = card(b.page, "quarterly-figures.pdf");
  const [tab] = await Promise.all([b.context.waitForEvent("page"), c.getByRole("button", { name: "View the PDF" }).click()]);
  await expect.poll(() => tab.url()).toMatch(/^blob:http:\/\/localhost:8790\//);
  // The tab has no way back to the room's page.
  expect(await tab.evaluate(() => window.opener)).toBeNull();
  // What it shows is a PDF (in the browser's own viewer).
  await expect.poll(() => tab.evaluate(() => document.contentType)).toBe("application/pdf");
  await tab.close();
});

test("a clip that's just a link is shown as a link, with Open", async () => {
  await sendText(a, "https://example.com/some/page?from=e2e");
  const c = card(b.page, "https://example.com/some/page?from=e2e");
  await expect(c.locator(".kind")).toHaveText("Link");
  const open = c.getByRole("link", { name: "Open the link" });
  await expect(open).toHaveAttribute("href", "https://example.com/some/page?from=e2e");
  await expect(open).toHaveAttribute("target", "_blank");
  await expect(open).toHaveAttribute("rel", /noopener/);
  await expect(c.locator(".body a")).toHaveAttribute("href", "https://example.com/some/page?from=e2e");
});

test("Edit changes a text clip and gives it a title, for everyone, marked edited", async () => {
  await sendText(a, "the first draft of the clip");
  const c = card(b.page, "the first draft of the clip");
  await c.getByRole("button", { name: "Edit" }).click();
  const title = c.getByRole("textbox", { name: "Title" }), text = c.getByRole("textbox", { name: "Text" });
  await expect(text).toBeFocused();
  await expect(text).toHaveValue("the first draft of the clip");
  await title.fill("Edited on the desktop");
  await text.fill("the second draft, edited on the other device");
  remember("Edited on the desktop", "the second draft, edited on the other device");
  await c.getByRole("button", { name: "Save" }).click();

  for (const page of [a.page, b.page]) {
    const now = card(page, "the second draft, edited on the other device");
    await expect(now).toBeVisible();
    await expect(now.locator(".ctitle")).toHaveText("Edited on the desktop");
    await expect(now.locator(".edited")).toHaveText("edited");
    await expect(card(page, "the first draft of the clip")).toHaveCount(0);
  }
  // Still the same clip, sent by the same device.
  await expect(clips(b.page)).toHaveCount(1);
  await expect(card(b.page, "the second draft").locator(".sender")).toHaveText("Kitchen Laptop");
});

test("Cancel or Escape leaves a clip as it was", async () => {
  await sendText(a, "a clip nobody ends up changing");
  const edits = () => a.upMessages().filter((m) => m.t === "edit").length, before = edits();
  const c = card(a.page, "a clip nobody ends up changing");
  await c.getByRole("button", { name: "Edit" }).click();
  await c.getByRole("textbox", { name: "Text" }).fill("a change that's thrown away");
  await c.getByRole("button", { name: "Cancel" }).click();
  await expect(c.getByRole("textbox", { name: "Text" })).toHaveCount(0);
  await c.getByRole("button", { name: "Edit" }).click();
  await c.getByRole("textbox", { name: "Title" }).fill("a title that's thrown away");
  await c.getByRole("textbox", { name: "Title" }).press("Escape");
  await expect(c.getByRole("textbox", { name: "Title" })).toHaveCount(0);
  await expect(card(b.page, "a clip nobody ends up changing").locator(".edited")).toHaveCount(0);
  await expect(card(b.page, "a change that's thrown away")).toHaveCount(0);
  await expect(card(b.page, "a clip nobody ends up changing").locator(".ctitle")).toHaveCount(0);
  expect(edits()).toBe(before); // nothing was sent
});

test("a file keeps the name it was sent with, in the clip; Edit gives it a title, in the heading", async () => {
  const body = Buffer.from("the draft report, given a title later\n");
  await attach(a, [{ name: "draft-report.txt", mimeType: "text/plain", buffer: body }]);
  await settled(a.page);
  const c = card(b.page, "draft-report.txt");
  // No title: the heading says File; the name is in the clip, whole.
  await expect(c.locator(".ctitle")).toHaveCount(0);
  await expect(c.locator(".meta .kind")).toHaveText("File");
  await expect(c.locator(".file b")).toHaveText("draft-report.txt");
  await c.getByRole("button", { name: "Edit" }).click();
  // A title, not the name; and a file has no text to edit.
  await expect(c.getByRole("textbox", { name: "File name" })).toHaveCount(0);
  await expect(c.getByRole("textbox", { name: "Text" })).toHaveCount(0);
  const title = c.getByRole("textbox", { name: "Title" });
  await expect(title).toHaveValue("");
  await title.fill("Final report");
  remember("Final report");
  await title.press("Enter");
  for (const page of [a.page, b.page]) {
    const f = card(page, "Final report");
    await expect(f.locator(".ctitle")).toHaveText("Final report");
    await expect(f.locator(".file b")).toHaveText("draft-report.txt");
  }
  const got = await download(a.page, () => card(a.page, "Final report").getByRole("button", { name: "Save", exact: true }).click());
  expect(got.name).toBe("draft-report.txt");
  expect(got.bytes.equals(body)).toBe(true);
});

test("a picture is named like a file: its name under it, and a title from Edit in the heading", async () => {
  await attach(a, [{ name: "orange-square.png", mimeType: "image/png", buffer: solidPng([240, 140, 20]) }]);
  await settled(a.page);
  const c = b.page.locator("#clips > article.clip.k-image");
  await expect(c.locator(".ctitle")).toHaveCount(0);
  await expect(c.locator(".meta .kind")).toHaveText("Picture");
  await expect(c.locator(".pname")).toHaveText("orange-square.png");
  await c.getByRole("button", { name: "Edit" }).click();
  await expect(c.getByRole("textbox", { name: "Title" })).toHaveValue("");
  await c.getByRole("textbox", { name: "Title" }).fill("Sunset colour sample");
  remember("Sunset colour sample");
  await c.getByRole("button", { name: "Save" }).click();
  await expect(a.page.locator("#clips > article.clip.k-image .ctitle")).toHaveText("Sunset colour sample");
  await expect(a.page.locator("#clips > article.clip.k-image .pname")).toHaveText("orange-square.png");
});

test("Delete asks for a second tap, then deletes the clip for everyone", async () => {
  await sendText(a, "a clip about to be deleted");
  await sendText(a, "a clip that stays put");
  const c = card(b.page, "a clip about to be deleted");
  // The first tap arms it; Escape disarms it.
  await c.getByRole("button", { name: "Delete for everyone in the room" }).click();
  await expect(c.getByRole("button", { name: "Tap again to delete for everyone" })).toContainText("Tap again");
  await b.page.keyboard.press("Escape");
  await expect(c.getByRole("button", { name: "Delete for everyone in the room" })).toBeVisible();
  // Armed, a tap elsewhere disarms it too.
  await c.getByRole("button", { name: "Delete for everyone in the room" }).click();
  await b.page.locator("#clips").click({ position: { x: 2, y: 2 } });
  await expect(c.getByRole("button", { name: "Delete for everyone in the room" })).toBeVisible();
  await expect(clips(a.page)).toHaveCount(2);

  await deleteClip(b.page, c);
  for (const page of [a.page, b.page]) {
    await expect(card(page, "a clip about to be deleted")).toHaveCount(0);
    await expect(card(page, "a clip that stays put")).toBeVisible();
  }
});

test("deleting a big picture deletes its full-size original too", async () => {
  await attach(a, [{ name: "big-photo-to-delete.png", mimeType: "image/png", buffer: noisyPng(760, 760, 3) }]);
  await settled(a.page);
  const c = b.page.locator("#clips > article.clip.k-image");
  await expect(c.getByRole("button", { name: "Full size" })).toBeVisible();
  // The room holds both: the smaller copy and the original.
  await expect(b.page.locator("#usageText")).toHaveText(/^(1\.[5-9]|[2-3]\.\d) MB$/);
  const before = b.upMessages().filter((m) => m.t === "delete").length;
  await deleteClip(b.page, c);
  await expect(clips(a.page)).toHaveCount(0);
  await expect(b.page.locator("#usageText")).toHaveText("0 B");
  // Two deletes: the picture and its original.
  expect(b.upMessages().filter((m) => m.t === "delete").length - before).toBe(2);
});

test("Clear all asks first: Cancel keeps everything, Clear all empties the room for everyone", async () => {
  await sendText(a, "the first of two clips to clear");
  await sendText(b, "the second of two clips to clear");
  await expect(clips(a.page)).toHaveCount(2);
  await a.page.getByRole("button", { name: "Clear all" }).click();
  const ask = askDialog(a.page);
  await expect(ask).toContainText("Delete all 2 clips for everyone in the room? This can't be undone.");
  // A destructive choice is never the default.
  await expect(ask.getByRole("button", { name: "Cancel" })).toBeFocused();
  await ask.getByRole("button", { name: "Cancel" }).click();
  await expect(clips(b.page)).toHaveCount(2);

  await a.page.getByRole("button", { name: "Clear all" }).click();
  await ask.getByRole("button", { name: "Clear all" }).click();
  for (const page of [a.page, b.page]) {
    await expect(clips(page)).toHaveCount(0);
    await expect(page.getByText("Nothing here yet")).toBeVisible();
    await expect(page.getByRole("button", { name: "Clear all" })).toBeDisabled();
  }
});

test("editing a clip another device changes meanwhile says so; Save keeps both changes", async () => {
  await sendText(a, "the original text both devices edit");
  const mine = card(a.page, "the original text both devices edit");
  await mine.getByRole("button", { name: "Edit" }).click();
  await mine.getByRole("textbox", { name: "Text" }).fill("the text as changed on the kitchen laptop");
  remember("the text as changed on the kitchen laptop");
  // Meanwhile the other device gives it a title.
  const theirs = card(b.page, "the original text both devices edit");
  await theirs.getByRole("button", { name: "Edit" }).click();
  await theirs.getByRole("textbox", { name: "Title" }).fill("Title from the desktop");
  remember("Title from the desktop");
  await theirs.getByRole("button", { name: "Save" }).click();
  await expect(mine.getByText("Changed on another device meanwhile. Save keeps what you changed here; Cancel shows theirs.")).toBeVisible();
  await mine.getByRole("button", { name: "Save" }).click();
  // Only what was changed here is changed: the other device's title stays.
  for (const page of [a.page, b.page]) {
    const now = card(page, "the text as changed on the kitchen laptop");
    await expect(now).toBeVisible();
    await expect(now.locator(".ctitle")).toHaveText("Title from the desktop");
  }
});

test("a clip deleted on another device while it's being edited here says so", async () => {
  await sendText(a, "a clip deleted mid-edit");
  const editing = card(b.page, "a clip deleted mid-edit");
  await editing.getByRole("button", { name: "Edit" }).click();
  await editing.getByRole("textbox", { name: "Text" }).fill("words that will have nowhere to go");
  await deleteClip(a.page, card(a.page, "a clip deleted mid-edit"));
  await expect(toast(b.page)).toHaveText("The clip you were editing was deleted on another device.");
  await expect(clips(b.page)).toHaveCount(0);
});

// Clear all counts clips as the list does: a big picture and its full-size
// original are one.
test("Clear all counts the clips shown: a big picture and its original are one", async () => {
  await attach(a, [{ name: "one-big-picture.png", mimeType: "image/png", buffer: noisyPng(720, 720, 9) }]);
  await expect(a.page.locator("#clipCount")).toHaveText("1");
  await a.page.getByRole("button", { name: "Clear all" }).click();
  await expect(askDialog(a.page)).toContainText("Delete all 1 clip for everyone in the room? This can't be undone.");
  await askDialog(a.page).getByRole("button", { name: "Cancel" }).click();
});
