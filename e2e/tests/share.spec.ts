// Sharing from another app (Android's share sheet): the service worker keeps
// what was shared, and the page asks which room it goes to.
import { test, expect } from "@playwright/test";
import { Device, newRoom, enter, card, remember, expectNothingReadableSent } from "./support/app";

test("shared from another app: a preview, the last room used as the main button, and one tap sends it there", async ({ browser }) => {
  const laptop = await Device.open(browser, { name: "Share Laptop" });
  const phone = await Device.open(browser, { name: "Share Phone", contextOptions: { serviceWorkers: "allow" } });
  const code = await newRoom(laptop);
  await enter(phone, code);
  const { page } = phone;
  await page.goto("/");
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload(); // (now the service worker has the page)
  remember("A shared article", "Look at this");
  // As the share sheet does: a form posted to ./?share, as a navigation
  // (from a plain page of the site: the app's own page allows no forms).
  await page.goto("/README.md");
  await page.evaluate(() => {
    const f = Object.assign(document.createElement("form"), { method: "post", action: "./?share", enctype: "multipart/form-data" });
    for (const [k, v] of [["title", "A shared article"], ["text", "Look at this"], ["url", "https://example.com/article"]])
      f.append(Object.assign(document.createElement("input"), { type: "hidden", name: k, value: v }));
    document.body.append(f);
    f.submit();
  });
  await page.waitForURL(/\/(\?shared)?$/);
  const pick = page.getByRole("dialog", { name: "Send to which room?" });
  await expect(pick).toContainText("A shared article");
  await expect(pick).toContainText("Shared from another app: some text.");
  const main = pick.getByRole("button", { name: new RegExp(`^Send to ${code.slice(0, 5)} ${code.slice(5)}`) });
  await expect(main).toHaveClass(/\bbtn\b/);
  await expect(pick.getByRole("button", { name: "New room" })).toHaveClass(/\bghost\b/);
  await main.click();
  await expect(card(laptop.page, "Look at this")).toBeVisible();
  await expectNothingReadableSent(laptop, phone);
  await laptop.close();
  await phone.close();
});
