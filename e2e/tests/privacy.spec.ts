// What reaches the server: every WebSocket frame (both ways) and every HTTP
// request is kept by the test, and none may hold anything readable: not the
// texts, titles, file names or contents, device names, the room's name, nor
// the room code itself. (Every other spec file checks the same for its own
// devices when it ends; this one does all of it in one room, on purpose.)
import { test, expect } from "@playwright/test";
import { Device, newRoom, enter, sendText, settled, attach, card, clips, readableIn } from "./support/app";
import { solidPng } from "./support/files";

test("nothing readable reaches the server: texts, titles, files, names, the room's name or its code", async ({ browser }) => {
  const a = await Device.open(browser, { name: "Privacy Kitchen Laptop" });
  const b = await Device.open(browser, { name: "Privacy Study Desktop" });
  const typed = {
    text: "the plaintext of a clip that must stay private",
    title: "A private clip title",
    secret: "private-secret-pin-449021",
    fileName: "private-tax-return.txt",
    fileBody: "contents of a private file, never readable on the server",
    pictureName: "private-family-photo.png",
    edited: "the edited plaintext, private as well",
    editedTitle: "An edited private title",
    fileTitle: "A private file's title",
    roomName: "Private Room Name",
    deviceRename: "Renamed Private Phone",
  };
  const code = await newRoom(a);
  await enter(b, code);

  await sendText(a, typed.text, { title: typed.title });
  await a.page.getByRole("button", { name: /^Secret/ }).click();
  await sendText(a, typed.secret);
  await attach(b, [
    { name: typed.fileName, mimeType: "text/plain", buffer: Buffer.from(typed.fileBody) },
    { name: typed.pictureName, mimeType: "image/png", buffer: solidPng([10, 20, 30]) },
  ]);
  await settled(b.page);
  await expect(clips(a.page)).toHaveCount(4);

  // Edits: a text and its title, a file's title.
  const t = card(b.page, typed.text);
  await t.getByRole("button", { name: "Edit" }).click();
  await t.getByRole("textbox", { name: "Title" }).fill(typed.editedTitle);
  await t.getByRole("textbox", { name: "Text" }).fill(typed.edited);
  await t.getByRole("button", { name: "Save" }).click();
  await expect(card(a.page, typed.edited)).toBeVisible();
  const f = card(a.page, typed.fileName);
  await f.getByRole("button", { name: "Edit" }).click();
  await f.getByRole("textbox", { name: "Title" }).fill(typed.fileTitle);
  await f.getByRole("button", { name: "Save" }).click();
  await expect(card(b.page, typed.fileTitle)).toBeVisible();

  // The room's name and a device's new name.
  await a.page.getByRole("button", { name: "Name this room", exact: true }).click();
  await a.page.getByRole("textbox", { name: "Room name (everyone in the room sees it)" }).fill(typed.roomName);
  await a.page.getByRole("textbox", { name: "Room name (everyone in the room sees it)" }).press("Enter");
  await expect(b.page.locator("#roomName")).toHaveText(typed.roomName);
  await b.page.getByTitle("Rename this device (everyone in the room sees it)").click();
  await b.page.getByRole("textbox", { name: "This device's name (everyone in the room sees it)" }).fill(typed.deviceRename);
  await b.page.getByRole("textbox", { name: "This device's name (everyone in the room sees it)" }).press("Enter");
  await expect(a.page.locator("#devices .chip:not(.me)")).toHaveText([typed.deviceRename]);

  // Downloaded on the other device (the file comes back from the server).
  const [dl] = await Promise.all([a.page.waitForEvent("download"), card(a.page, typed.fileTitle).getByRole("button", { name: "Save", exact: true }).click()]);
  expect(dl.suggestedFilename()).toBe(typed.fileName);
  // A device joining later is sent it all again.
  const c = await Device.open(browser, { name: "Privacy Late Tablet" });
  await enter(c, code);
  await expect(clips(c.page)).toHaveCount(4);
  await expect(c.page.locator("#roomName")).toHaveText(typed.roomName);

  // What was captured is real: clips, edits, names and the room's name all went up the line...
  const ups = [...a.upMessages(), ...b.upMessages()];
  for (const kind of ["clip", "edit", "name", "title"]) expect(ups.some((m) => m.t === kind), kind).toBe(true);
  expect(c.frames.filter((f) => f.dir === "down").length).toBeGreaterThan(4);
  // ...and the server holds only ciphertext: none of it readable, in any form.
  const plain = [...Object.values(typed), "Privacy Kitchen Laptop", "Privacy Study Desktop", "Privacy Late Tablet", code, `${code.slice(0, 5)} ${code.slice(5)}`];
  const sent = [a, b, c].flatMap((d) => d.sent());
  expect(readableIn(sent, plain)).toEqual([]);
  // The server is told only a 32-hex room id, never the code.
  const create = a.requests.find((r) => r.method === "POST" && r.url.endsWith(":8788/rooms"))!;
  const id = JSON.parse(create.body!.toString()).id;
  expect(id).toMatch(/^[0-9a-f]{32}$/);
  for (const d of [a, b, c]) for (const r of d.requests) expect(r.url).not.toContain(code);
  expect([a, b, c].flatMap((d) => d.requests.filter((r) => r.url.includes(":8788/rooms/")).map((r) => r.url.split("/rooms/")[1].split("/")[0]))).toEqual(
    expect.arrayContaining([id]),
  );
  // The page only ever talks to its own site and the room server.
  for (const d of [a, b, c]) for (const r of d.requests) expect(r.url).toMatch(/^(http:\/\/localhost:(8790|8788)\/|blob:|data:)/);

  for (const d of [a, b, c]) await d.close();
});

test("the check itself finds plaintext when it is there, as it is or in base64", () => {
  const p = "a plaintext that leaked out";
  expect(readableIn([{ what: "frame", data: JSON.stringify({ t: "clip", meta: p }) }], [p])).toHaveLength(1);
  expect(readableIn([{ what: "frame", data: Buffer.concat([Buffer.from([0, 0, 0, 2]), Buffer.from("{}"), Buffer.from(p)]) }], [p])).toHaveLength(1);
  for (const lead of ["", "x", "xy"])
    expect(readableIn([{ what: "frame", data: JSON.stringify({ meta: Buffer.from(`{"k":"text","name":"${lead}${p}"}`).toString("base64") }) }], [p])).toHaveLength(1);
  expect(readableIn([{ what: "frame", data: "nothing to see here" }], [p])).toEqual([]);
});

test("the page won't run inside another site's frame", async ({ browser }) => {
  const d = await Device.open(browser, { name: "Framing Test Laptop" });
  await d.page.setContent(`<iframe src="http://localhost:8790/#room=KQF39EHMWX" width="800" height="600"></iframe>`);
  const frame = d.page.frameLocator("iframe");
  await expect(frame.locator("html")).toHaveClass(/\bframed\b/);
  await expect(frame.getByRole("button", { name: "New room" })).toBeHidden();
  await expect(frame.locator("#room")).toBeHidden();
  // And it never connected to the room in its link.
  expect(d.connections).toBe(0);
  await d.close();
});

