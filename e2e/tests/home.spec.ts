// The home page: New room, joining by code or link, Your rooms and Forget,
// How it works, the privacy box, the theme button and the footer credit.
import { test, expect } from "@playwright/test";
import { Device, newRoom, enter, sendText, card, toast, live, codeOf, expectNothingReadableSent } from "./support/app";

// The tests here run in order and share what they set up (the same devices,
// often a room): after one fails, the rest are skipped rather than run without
// what they need, so only the real failure is reported.
test.describe.configure({ mode: "serial" });

let host: Device, code: string;
const devices: Device[] = [];
const device = async (browser: import("@playwright/test").Browser, name: string, contextOptions = {}) => {
  const d = await Device.open(browser, { name, contextOptions });
  devices.push(d);
  return d;
};

test.beforeAll(async ({ browser }) => {
  host = await device(browser, "Home Host Laptop");
  code = await newRoom(host);
  await sendText(host, "a clip already in the home test room");
});
test.afterAll(async () => {
  await expectNothingReadableSent(...devices);
  for (const d of devices) await d.close();
});

test("the home page offers New room, a join box, and the credit with its Source code link", async ({ browser }) => {
  const { page } = await device(browser, "Fresh Visitor One");
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(/Paste on one device,\s*see it on the other\./);
  await expect(page.getByRole("button", { name: "New room" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Room code or link" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Join" })).toBeVisible();
  // A device that has opened no room has no list of them.
  await expect(page.getByRole("heading", { name: "Your rooms" })).toBeHidden();
  const credit = page.locator("footer.credit");
  await expect(credit).toContainText("Made by Kevin Chan");
  const source = credit.getByRole("link", { name: "Source code" });
  await expect(source).toBeVisible();
  await expect(source).toHaveAttribute("href", "https://github.com/kevincgith/clipboard");
  await expect(source).toHaveAttribute("target", "_blank");
  await expect(credit.getByRole("link", { name: "AGPL-3.0" })).toHaveAttribute("href", /LICENSE$/);
  await expect(page).toHaveTitle("Clipboard");
});

test("How it works shows the three steps, leads to the privacy box, and closes", async ({ browser }) => {
  const { page } = await device(browser, "Fresh Visitor Two");
  await page.goto("/");
  await page.getByRole("button", { name: "How it works" }).click();
  const help = page.getByRole("dialog", { name: "How it works" });
  await expect(help).toBeVisible();
  await expect(help.getByRole("listitem")).toHaveCount(3);
  await expect(help).toContainText("Open a room on this device.");
  await help.getByRole("button", { name: "Got it" }).click();
  await expect(help).toBeHidden();

  // Again, then on to the privacy box.
  await page.getByRole("button", { name: "How it works" }).click();
  await help.getByRole("button", { name: "How your clips are kept private" }).click();
  await expect(help).toBeHidden();
  const privacy = page.getByRole("dialog", { name: "How your clips are kept private" });
  await expect(privacy).toBeVisible();
  await expect(privacy.getByRole("heading", { name: "The room code is the key" })).toBeVisible();
  await expect(privacy).toContainText("PBKDF2-SHA256, 600,000 rounds");
  await expect(privacy.getByRole("heading", { name: "What the server can and can't see" })).toBeVisible();
  // Escape closes it too.
  await page.keyboard.press("Escape");
  await expect(privacy).toBeHidden();
});

test("the theme button steps Auto, Light, Dark and back, and is remembered", async ({ browser }) => {
  // A device set to dark: Auto follows it.
  const { page } = await device(browser, "Dark Mode Visitor", { colorScheme: "dark" });
  await page.goto("/");
  const html = page.locator("html");
  const theme = page.locator("#themeBtn");
  await expect(theme).toHaveAccessibleName("Theme: Auto (matches your device). Change it");
  await expect(html).toHaveAttribute("data-theme", "dark");

  await theme.click();
  await expect(theme).toHaveAccessibleName("Theme: Light. Change it");
  await expect(html).toHaveAttribute("data-theme", "light");
  await page.reload();
  await expect(html).toHaveAttribute("data-theme", "light");
  await expect(theme).toHaveAccessibleName("Theme: Light. Change it");

  await theme.click();
  await expect(theme).toHaveAccessibleName("Theme: Dark. Change it");
  await expect(html).toHaveAttribute("data-theme", "dark");

  await theme.click();
  await expect(theme).toHaveAccessibleName("Theme: Auto (matches your device). Change it");
  await expect(html).toHaveAttribute("data-theme", "dark");
  expect(await page.evaluate(() => localStorage.getItem("clipboard.theme"))).toBeNull();
});

test("New room opens a new room, with a 10-character code, and lists it under Your rooms", async ({ browser }) => {
  const d = await device(browser, "Room Maker Laptop");
  const made = await newRoom(d);
  expect(made).toMatch(/^[34679ACDEFGHJKMNPQRTUVWXY]{10}$/);
  expect(made).not.toBe(code);
  await expect(d.page.getByRole("button", { name: /Room code/ })).toContainText(`${made.slice(0, 5)} ${made.slice(5)}`);
  await expect(d.page.getByText("Nothing here yet")).toBeVisible();
  await expect(d.page).toHaveTitle(`${made.slice(0, 5)} ${made.slice(5)} - Clipboard`);

  await d.page.getByRole("button", { name: "Leave the room" }).click();
  await expect(d.page.getByRole("button", { name: "New room" })).toBeVisible();
  await expect(d.page).toHaveURL(/\/$/);
  const list = d.page.locator("#recentList");
  await expect(d.page.getByRole("heading", { name: "Your rooms" })).toBeVisible();
  await expect(list.getByRole("listitem")).toHaveCount(1);
  await expect(list).toContainText(`${made.slice(0, 5)} ${made.slice(5)}`);
  await expect(list).toContainText("opened just now");
});

test("joins a room by its code, typed in lower case with a space", async ({ browser }) => {
  const d = await device(browser, "Code Typer Laptop");
  await d.page.goto("/");
  await d.page.getByRole("textbox", { name: "Room code or link" }).fill(`${code.slice(0, 5).toLowerCase()} ${code.slice(5).toLowerCase()}`);
  await d.page.getByRole("button", { name: "Join" }).click();
  await live(d.page);
  expect(codeOf(d.page)).toBe(code);
  await expect(card(d.page, "a clip already in the home test room")).toBeVisible();
});

test("a code being typed is spaced 5 + 5, the cursor kept in place; a link is left as it is", async ({ browser }) => {
  const { page } = await device(browser, "Code Spacer Laptop");
  await page.goto("/");
  const box = page.getByRole("textbox", { name: "Room code or link" });
  await box.pressSequentially("kqf39");
  await expect(box).toHaveValue("kqf39");
  await box.pressSequentially("e");
  await expect(box).toHaveValue("kqf39 e");
  await box.pressSequentially("hmwx");
  await expect(box).toHaveValue("kqf39 ehmwx");
  // A backspace just after the space steps over it; the next takes a character.
  await box.press("End");
  for (let i = 0; i < 4; i++) await box.press("ArrowLeft");
  await box.press("Backspace");
  await expect(box).toHaveValue("kqf39 hmwx");
  await box.press("Backspace");
  await box.press("Backspace");
  await expect(box).toHaveValue("kqf3h mwx");
  // Typed in the middle: the cursor stays after what was typed.
  await box.pressSequentially("9e");
  await expect(box).toHaveValue("kqf39 ehmwx");
  expect(await box.evaluate((e: HTMLInputElement) => e.selectionStart)).toBe(7);
  // Typed with a dash, or no space: spaced all the same.
  await box.fill("KQF39-EHMWX");
  await box.dispatchEvent("input");
  await expect(box).toHaveValue("KQF39 EHMWX");
  // A link stays exactly as it was typed.
  await box.fill("https://example.com/#room=KQF39EHMWX");
  await box.dispatchEvent("input");
  await expect(box).toHaveValue("https://example.com/#room=KQF39EHMWX");
});

test("joins a room by pasting its link into the join box, with Enter", async ({ browser }) => {
  const d = await device(browser, "Link Paster Laptop");
  await d.page.goto("/");
  const box = d.page.getByRole("textbox", { name: "Room code or link" });
  await box.fill(`http://localhost:8790/#room=${code}`);
  await box.press("Enter");
  await live(d.page);
  expect(codeOf(d.page)).toBe(code);
  await expect(card(d.page, "a clip already in the home test room")).toBeVisible();
});

test("a code that isn't a room code is turned away with an example", async ({ browser }) => {
  const { page } = await device(browser, "Typo Visitor Laptop");
  await page.goto("/");
  await page.getByRole("textbox", { name: "Room code or link" }).fill("HELLO");
  await page.getByRole("button", { name: "Join" }).click();
  await expect(toast(page)).toHaveText("A room code is 10 letters and digits, like KQF39 EHMWX.");
  await expect(page.locator("#home")).toBeVisible();
  // Letters that codes never use (0, O, 1, I, ...) don't make a code either.
  await page.getByRole("textbox", { name: "Room code or link" }).fill("ABCDE0OIL1");
  await page.getByRole("button", { name: "Join" }).click();
  await expect(toast(page)).toHaveText("A room code is 10 letters and digits, like KQF39 EHMWX.");
});

test("Your rooms opens a room again, and Forget takes it off the list while the room stays", async ({ browser }) => {
  const d = await device(browser, "Forgetful Visitor");
  await enter(d, code);
  await d.page.getByRole("button", { name: "Leave the room" }).click();
  const list = d.page.locator("#recentList");
  await expect(list.getByRole("listitem")).toHaveCount(1);

  // Tapping it opens the room.
  await list.getByRole("button", { name: new RegExp(`${code.slice(0, 5)} ${code.slice(5)}`) }).click();
  await live(d.page);
  await expect(card(d.page, "a clip already in the home test room")).toBeVisible();
  await d.page.getByRole("button", { name: "Leave the room" }).click();

  // Forget: off the list (the list goes with its last room)...
  await list.getByRole("button", { name: "Forget" }).click();
  await expect(d.page.getByRole("heading", { name: "Your rooms" })).toBeHidden();
  expect(await d.page.evaluate(() => localStorage.getItem("clipboard.rooms"))).toBe("[]");
  // ...and still there to join, with what's in it.
  await enter(d, code);
  await expect(card(d.page, "a clip already in the home test room")).toBeVisible();
});

test("the brand link leaves the room for the home page", async ({ browser }) => {
  const d = await device(browser, "Brand Clicker Laptop");
  await enter(d, code);
  await d.page.getByRole("link", { name: "Clipboard" }).click();
  await expect(d.page.getByRole("button", { name: "New room" })).toBeVisible();
  await expect(d.page.locator("#room")).toBeHidden();
});
