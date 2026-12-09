// Export: everything in the room, decrypted, saved on the device. Text only:
// one .txt or a zip of one each. With pictures or files: a zip ("One file" or
// "A file each" for the text), pictures at full size. Secrets are asked about.
import { test, expect } from "@playwright/test";
import { Device, newRoom, enter, sendText, settled, attach, clearRoom, clips, askDialog, toast, expectNothingReadableSent } from "./support/app";
import { download } from "./support/page";
import { noisyPng, unzip } from "./support/files";

// The tests here run in order and share what they set up (the same devices,
// often a room): after one fails, the rest are skipped rather than run without
// what they need, so only the real failure is reported.
test.describe.configure({ mode: "serial" });

let a: Device, b: Device, code: string;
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
  await expectNothingReadableSent(a, b);
  await a.close();
  await b.close();
});

const fmt = (c: string) => `${c.slice(0, 5)} ${c.slice(5)}`;
const base = () => new RegExp(`^${fmt(code)} \\d{4}-\\d{2}-\\d{2}\\.(txt|zip)$`);
const exportBtn = (d: Device) => d.page.getByRole("button", { name: "Export every clip" });

test("an empty room has nothing to export", async () => {
  await expect(exportBtn(a)).toBeDisabled();
});

test("a room of only text exports one text file, oldest first, or a zip with a file for each", async () => {
  await sendText(a, "the first text clip in the export", { title: "Export title one" });
  await sendText(b, "the second text clip in the export\nwith a second line");
  await expect(clips(b.page)).toHaveCount(2);

  await exportBtn(b).click();
  const ask = askDialog(b.page);
  await expect(ask).toContainText("Export 2 text clips as one text file, or as a zip with a file for each?");
  const txt = await download(b.page, () => ask.getByRole("button", { name: "Text file" }).click());
  expect(txt.name).toMatch(base());
  expect(txt.name.endsWith(".txt")).toBe(true);
  const body = txt.bytes.toString("utf8");
  expect(body).toMatch(new RegExp(`^Clipboard room \\(${fmt(code)}\\)\\nExported .*: 2 text clips, oldest first\\.`));
  expect(body).toMatch(/Export title one · Kitchen Laptop · /);
  expect(body).toMatch(/\nStudy Desktop · /);
  const first = body.indexOf("the first text clip in the export"), second = body.indexOf("the second text clip in the export\nwith a second line");
  expect(first).toBeGreaterThan(0);
  expect(second).toBeGreaterThan(first);

  await exportBtn(b).click();
  const zip = await download(b.page, () => ask.getByRole("button", { name: "Zip" }).click());
  expect(zip.name).toMatch(base());
  expect(zip.name.endsWith(".zip")).toBe(true);
  const files = unzip(zip.bytes);
  expect([...files.keys()].sort()).toEqual(["Export title one.txt", "the second text clip in the export.txt"]);
  expect(files.get("Export title one.txt")!.toString("utf8")).toBe("the first text clip in the export");
  expect(files.get("the second text clip in the export.txt")!.toString("utf8")).toBe("the second text clip in the export\nwith a second line");

  // Cancel saves nothing.
  await exportBtn(b).click();
  await ask.getByRole("button", { name: "Cancel" }).click();
  await expect(ask).toBeHidden();
});

test("with pictures and files it's a zip, pictures at full size, the text in one file or a file each", async () => {
  const photo = noisyPng(720, 720, 11); // big: shown smaller, the original kept
  const sheet = Buffer.from("item,cost\nbread,2.50\n");
  await sendText(a, "a text clip that goes in the zip");
  await attach(a, [{ name: "garden-photo.png", mimeType: "image/png", buffer: photo }]);
  await settled(a.page);
  await attach(b, [{ name: "shopping-costs.csv", mimeType: "text/csv", buffer: sheet }]);
  await settled(b.page);
  await expect(clips(a.page)).toHaveCount(3);

  await exportBtn(a).click();
  const ask = askDialog(a.page);
  await expect(ask).toContainText("The zip will have 1 text clip in it too. Put it in one text file, or a file for each?");
  const one = await download(a.page, () => ask.getByRole("button", { name: "One file" }).click());
  expect(one.name).toMatch(base());
  expect(one.name.endsWith(".zip")).toBe(true);
  await expect(toast(a.page)).toHaveText("Exported.");
  let files = unzip(one.bytes);
  expect([...files.keys()].sort()).toEqual(["Text clips.txt", "garden-photo.png", "shopping-costs.csv"]);
  expect(files.get("garden-photo.png")!.equals(photo)).toBe(true); // the original, not the smaller copy
  expect(files.get("shopping-costs.csv")!.equals(sheet)).toBe(true);
  expect(files.get("Text clips.txt")!.toString("utf8")).toContain("a text clip that goes in the zip");

  await exportBtn(a).click();
  const each = await download(a.page, () => ask.getByRole("button", { name: "A file each" }).click());
  files = unzip(each.bytes);
  expect([...files.keys()].sort()).toEqual(["a text clip that goes in the zip.txt", "garden-photo.png", "shopping-costs.csv"]);
  expect(files.get("a text clip that goes in the zip.txt")!.toString("utf8")).toBe("a text clip that goes in the zip");
});

test("secrets are left out of an export unless the answer is Include", async () => {
  await a.page.getByRole("button", { name: /^Secret/ }).click();
  await sendText(a, "the-vault-combination-31-07-22");
  await sendText(a, "an ordinary clip to export");
  await exportBtn(b).click();
  const ask = askDialog(b.page);
  await expect(ask).toContainText("1 clip here is marked secret. Include it in the export? Anything exported is saved on this device as plain text, not hidden.");
  await ask.getByRole("button", { name: "Leave out" }).click();
  await expect(ask).toContainText("Export 1 text clip as one text file");
  const without = await download(b.page, () => ask.getByRole("button", { name: "Text file" }).click());
  expect(without.bytes.toString("utf8")).toContain("an ordinary clip to export");
  expect(without.bytes.toString("utf8")).not.toContain("the-vault-combination");

  await exportBtn(b).click();
  await ask.getByRole("button", { name: "Include" }).click();
  await expect(ask).toContainText("Export 2 text clips");
  const withIt = await download(b.page, () => ask.getByRole("button", { name: "Text file" }).click());
  const body = withIt.bytes.toString("utf8");
  expect(body).toContain("the-vault-combination-31-07-22");
  expect(body).toMatch(/\nsecret · Kitchen Laptop · /);
});
