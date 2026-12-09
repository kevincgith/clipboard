import { defineConfig } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// One folder per run (made once, in the main process; the test workers get
// it through the environment): the worker's store (a fresh one, so the
// server's per-address limits and rooms from earlier runs don't carry over)
// and the tests' own count of what they've asked the server for (see
// tests/support/gate.ts).
process.env.CLIPBOARD_E2E_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), "clipboard-e2e-"));
const RUN_DIR = process.env.CLIPBOARD_E2E_DIR;

export const PAGE_PORT = 8790;
const API_PORT = 8788; // fixed: the page talks to localhost:8788 when served from localhost

export default defineConfig({
  testDir: "./tests",
  // One at a time: every browser here shares one address, and the server
  // lets an address open only so many rooms and connections a minute.
  workers: 1,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  // Generous: a test may wait at the gate for the server's rate limits.
  timeout: 180_000,
  expect: { timeout: 15_000 },
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : [["list"]],
  use: {
    browserName: "chromium",
    channel: "chrome", // the Mac's own Google Chrome: nothing is downloaded
    baseURL: `http://localhost:${PAGE_PORT}`,
    viewport: { width: 1280, height: 900 },
    colorScheme: "light",
    // The Android share target's service worker isn't under test, and a
    // service worker would hide the page's requests from interception.
    serviceWorkers: "block",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer: [
    {
      command: `npx wrangler dev --port ${API_PORT} --persist-to "${path.join(RUN_DIR, "store")}"`,
      cwd: path.resolve(import.meta.dirname, "../worker"),
      url: `http://localhost:${API_PORT}/health`,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
      env: { WRANGLER_SEND_METRICS: "false" },
      stdout: "ignore",
      stderr: "pipe",
    },
    {
      command: `python3 -m http.server ${PAGE_PORT} --bind 127.0.0.1 --directory ..`,
      url: `http://127.0.0.1:${PAGE_PORT}/index.html`,
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
      stdout: "ignore",
      stderr: "ignore",
    },
  ],
});
