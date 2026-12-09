// Sending: typed text (Send, ⌘/Ctrl+Enter), titles, the Paste button, pasting
// on the page, Attach, dropping files, pictures (big ones as a smaller copy
// with Full size), long text as a .txt file, and the same file sent once.
import { test, expect } from "@playwright/test";
import { Device, newRoom, enter, sendText, settled, attach, clearRoom, card, clips, toast, askDialog, remember, expectNothingReadableSent } from "./support/app";
import { putText, putPng, dragFilesOver, dropFiles, download } from "./support/page";
import { solidPng, noisyPng } from "./support/files";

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

test("text sent with the Send button shows on both devices, with who sent it", async () => {
  const send = a.page.getByRole("button", { name: "Send", exact: true });
  await expect(send).toBeDisabled();
  await a.page.getByLabel("Text to send").fill("   ");
  await expect(send).toBeDisabled();

  await sendText(a, "Hello from the kitchen, sent with Send");
  const mine = card(a.page, "Hello from the kitchen, sent with Send");
  await expect(mine).toContainText("You");
  await expect(mine).toContainText("just now");
  const theirs = card(b.page, "Hello from the kitchen, sent with Send");
  await expect(theirs).toBeVisible();
  await expect(theirs.locator(".sender")).toHaveText("Kitchen Laptop");
  await expect(theirs.locator(".sender")).toHaveAttribute("title", "Sent from Kitchen Laptop");
  // The composer is empty again, ready for the next one.
  await expect(a.page.getByLabel("Text to send")).toHaveValue("");
  await expect(a.page.locator("#clipCount")).toHaveText("1");
  await expect(b.page.locator("#clipCount")).toHaveText("1");
});

test("⌘/Ctrl+Enter sends, and plain Enter starts a new line", async () => {
  // The hint by Send says so.
  await expect(a.page.locator("#sendHint")).toHaveText(/^⌘\s*\+\s*Enter$/);
  const box = a.page.getByLabel("Text to send");
  await box.fill("first line of the keyboard clip");
  await box.press("Enter");
  await box.pressSequentially("second line");
  await expect(box).toHaveValue("first line of the keyboard clip\nsecond line");
  remember("first line of the keyboard clip\nsecond line");
  await box.press("ControlOrMeta+Enter");
  await settled(a.page);
  const theirs = card(b.page, "first line of the keyboard clip");
  await expect(theirs).toBeVisible();
  await expect(theirs.locator(".txt")).toHaveText("first line of the keyboard clip\nsecond line");
  await expect(box).toHaveValue("");
});

test("a title goes on the next clip sent, then the title box clears", async () => {
  const title = a.page.getByLabel("Title for what you send next (optional)");
  await title.fill("Wifi details for guests");
  remember("Wifi details for guests");
  // Enter in the title box moves on to the text.
  await title.press("Enter");
  await expect(a.page.getByLabel("Text to send")).toBeFocused();
  await a.page.getByLabel("Text to send").fill("network name is KitchenNet-5G");
  remember("network name is KitchenNet-5G");
  await a.page.getByRole("button", { name: "Send", exact: true }).click();
  await settled(a.page);
  await expect(title).toHaveValue("");
  const theirs = card(b.page, "network name is KitchenNet-5G");
  await expect(theirs.locator(".ctitle")).toHaveText("Wifi details for guests");
  // The next clip has no title.
  await sendText(a, "an untitled clip after the titled one");
  await expect(card(b.page, "an untitled clip after the titled one").locator(".ctitle")).toHaveCount(0);
});

test("the Paste button sends the text on the clipboard, once", async () => {
  await putText(a.page, "copied elsewhere then pasted with the button");
  remember("copied elsewhere then pasted with the button");
  await a.page.getByRole("button", { name: "Paste" }).click();
  await expect(toast(a.page)).toHaveText("Sent");
  await expect(card(b.page, "copied elsewhere then pasted with the button")).toBeVisible();
  // The same again, while it's still in the room: not sent twice.
  await a.page.getByRole("button", { name: "Paste" }).click();
  await expect(toast(a.page)).toHaveText("That's already in the room.");
  await settled(a.page);
  await expect(clips(b.page)).toHaveCount(1);
});

test("the Paste button sends a picture on the clipboard", async () => {
  await putPng(a.page, solidPng([200, 40, 40]));
  await a.page.getByRole("button", { name: "Paste" }).click();
  await settled(a.page);
  const pic = b.page.getByRole("img", { name: "Image from Kitchen Laptop" });
  await expect(pic).toBeVisible();
  await expect(pic).toHaveJSProperty("naturalWidth", 64);
  await expect(a.page.getByRole("img", { name: "Image from you" })).toBeVisible();
});

test("pressing ⌘V on the page sends what's on the clipboard straight away", async () => {
  await expect(a.page.locator("#tip")).toHaveText(/Tip: press ⌘\s*\+\s*V anywhere on the page/);
  await putText(a.page, "pasted onto the page with the keyboard");
  remember("pasted onto the page with the keyboard");
  await a.page.locator("#clips").click({ position: { x: 5, y: 5 }, force: true }).catch(() => {});
  await a.page.locator("body").press("ControlOrMeta+V");
  await expect(card(b.page, "pasted onto the page with the keyboard")).toBeVisible();
  // Pasted into the text box instead, it waits there for Send.
  await putText(a.page, "pasted into the box to edit first");
  remember("pasted into the box to edit first");
  await a.page.getByLabel("Text to send").focus();
  await a.page.getByLabel("Text to send").press("ControlOrMeta+V");
  await expect(a.page.getByLabel("Text to send")).toHaveValue("pasted into the box to edit first");
  await expect(card(b.page, "pasted into the box to edit first")).toHaveCount(0);
  await a.page.getByLabel("Text to send").fill("");
});

test("Attach sends several files, each its own clip, each with the title", async () => {
  const notes = Buffer.from("these are the meeting notes, attached as a text file\n");
  await attach(a, [
    { name: "meeting-notes.txt", mimeType: "text/plain", buffer: notes },
    { name: "blue-square.png", mimeType: "image/png", buffer: solidPng([30, 60, 220]) },
  ], "Attached together");
  await expect(toast(a.page)).toHaveText("Sending 2 files");
  await settled(a.page);
  await expect(clips(b.page)).toHaveCount(2);
  const file = card(b.page, "meeting-notes.txt");
  await expect(file).toContainText(`${notes.length} B · TXT file`);
  await expect(file.locator(".ctitle")).toHaveText("Attached together");
  const pic = b.page.locator("#clips > article.clip.k-image");
  await expect(pic.getByRole("img", { name: "Image from Kitchen Laptop" })).toBeVisible();
  await expect(pic.locator(".ctitle")).toHaveText("Attached together");
  // The picture saves under the name it was sent with.
  await expect(pic.getByRole("link", { name: "Save the image" })).toHaveAttribute("download", "blue-square.png");
  await expect(a.page.getByLabel("Title for what you send next (optional)")).toHaveValue("");
});

test("files dragged onto the page show the drop cover, and are sent when dropped", async () => {
  const body = Buffer.from("a file that arrived by drag and drop\n");
  remember("dropped-file.txt", body);
  await dragFilesOver(a.page, [{ name: "dropped-file.txt", mimeType: "text/plain", buffer: body }]);
  await expect(a.page.locator("#drop")).toBeVisible();
  await expect(a.page.locator("#drop")).toHaveText("Drop to send it");
  await dropFiles(a.page);
  await expect(a.page.locator("#drop")).toBeHidden();
  await expect(card(b.page, "dropped-file.txt")).toBeVisible();
  const got = await download(b.page, () => card(b.page, "dropped-file.txt").getByRole("button", { name: "Save", exact: true }).click());
  expect(got.name).toBe("dropped-file.txt");
  expect(got.bytes.equals(body)).toBe(true);
});

test("a big picture shows as a smaller copy, and Full size downloads the original exactly", async () => {
  const big = noisyPng(800, 800, 7); // about 1.9 MB: too big to show as it is
  expect(big.length).toBeGreaterThan(1_000_000);
  await attach(a, [{ name: "holiday-photo.png", mimeType: "image/png", buffer: big }]);
  await settled(a.page);
  // One card (the original goes along hidden), showing a smaller copy.
  await expect(clips(b.page)).toHaveCount(1);
  const pic = b.page.locator("#clips > article.clip.k-image");
  await expect(pic.getByRole("img", { name: "Image from Kitchen Laptop" })).toBeVisible();
  await expect(pic.locator(".foot")).toContainText(`full size ${(big.length / 1024 / 1024).toFixed(1)} MB`);
  // What's shown: its size, smaller than the original, and under 1 MB.
  const foot = (await pic.locator(".foot").textContent()) ?? "";
  const m = foot.match(/^(\d+) × (\d+) · ([\d.]+) (KB|MB) · full size/);
  expect(m, foot).not.toBeNull();
  expect(Number(m![3]) * (m![4] === "MB" ? 1024 * 1024 : 1024)).toBeLessThanOrEqual(1_000_000);
  // Saved, it's the smaller copy's own type. (In the grid, Full size stands
  // in for Save: it's there, hidden.)
  await expect(pic.locator("a.save")).toBeHidden();
  await expect(pic.locator("a.save")).toHaveAttribute("download", /^holiday-photo\.(webp|jpg)$/);

  const got = await download(b.page, () => pic.getByRole("button", { name: "Full size" }).click());
  expect(got.name).toBe("holiday-photo.png");
  expect(got.bytes.equals(big)).toBe(true);
});

test("text over 256 KB asks first, then goes as a .txt file", async () => {
  const long = "Server log from the night shift\n" + "0123456789abcdef log line\n".repeat(11_000);
  expect(Buffer.byteLength(long)).toBeGreaterThan(256 * 1024);
  remember("Server log from the night shift");
  const box = a.page.getByLabel("Text to send");
  // (As if pasted in: typing 290 KB through fill() takes Playwright minutes.)
  await box.evaluate((el: HTMLTextAreaElement, t) => {
    el.value = t;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }, long);
  await a.page.getByRole("button", { name: "Send", exact: true }).click();
  const ask = askDialog(a.page);
  await expect(ask).toContainText("more than a text clip can hold (256 KB). Send it as a text file instead?");
  // Cancel: nothing sent, and the text is still there.
  await ask.getByRole("button", { name: "Cancel" }).click();
  await expect(ask).toBeHidden();
  expect((await box.inputValue()).length).toBe(long.length);
  await expect(clips(a.page)).toHaveCount(0);

  await a.page.getByRole("button", { name: "Send", exact: true }).click();
  await ask.getByRole("button", { name: "Send as file" }).click();
  await expect(toast(a.page)).toHaveText(/Sent as a text file/);
  await settled(a.page);
  await expect(box).toHaveValue("");
  const file = card(b.page, "Server log from the night shift.txt");
  await expect(file).toBeVisible();
  const got = await download(b.page, () => file.getByRole("button", { name: "Save", exact: true }).click());
  expect(got.name).toBe("Server log from the night shift.txt");
  expect(got.bytes.toString("utf8")).toBe(long);
});

test("the same file attached again while it's still in the room is sent once", async () => {
  const body = Buffer.from("only one copy of this should ever arrive\n");
  await attach(a, [{ name: "once-only.txt", mimeType: "text/plain", buffer: body }]);
  await attach(a, [{ name: "once-only.txt", mimeType: "text/plain", buffer: body }], undefined, 0);
  await expect(toast(a.page)).toHaveText(`"once-only.txt" is already in the room.`);
  await settled(a.page);
  await expect(card(b.page, "once-only.txt")).toHaveCount(1);
  // An empty file isn't sent at all.
  await attach(a, [{ name: "empty-file.txt", mimeType: "text/plain", buffer: Buffer.alloc(0) }], undefined, 0);
  await expect(toast(a.page)).toHaveText(`"empty-file.txt" is empty (or a folder).`);
});
