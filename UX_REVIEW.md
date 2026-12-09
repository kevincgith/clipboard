# Clipboard: UX review

Reviewed 9 December 2026. Recommendations only; nothing in here has been built.

## The app in five lines

1. **Stack.** One file, `index.html`: plain JavaScript and CSS with system fonts and inline SVG icons, no build step, served by GitHub Pages. The server is a Cloudflare Worker with one Durable Object per room (`worker/`).
2. **Styling.** CSS custom properties with light, dark and Auto themes, a 680 px column (960 px for the grid on wide screens), and a strict CSP (`default-src 'none'`).
3. **Service worker and share target.** `sw.js` only catches Android share-sheet posts to `./?share`, keeps them on the device, and redirects to `./?shared`, which asks "Send to which room?". It caches nothing else, so every visit loads the page fresh.
4. **Dialogs.** All are native `<dialog>`: ask (confirm), help, privacy ("security"), share picker, QR scanner, and picture viewer.
5. **Crypto flow.** The room code is made in the browser and lives only after the `#`. PBKDF2-SHA256 (600,000 rounds), then HKDF, turns it into an AES-GCM key, which stays on the device, and a room id, which is all the server sees. Every clip, name and device name is sealed, with authenticated data that binds it to its room and slot.

## How it was tested

- I drove two browsers at once with Playwright in Chrome: an iPhone 15 profile (393 × 659, touch, 3×) and a 1440 × 900 desktop, against a local Worker. They created a room, joined it and synced live.
- I took more screenshots at 375, 768 and 1440 px in dark and light (`ux-review/screenshots/`, 71 files), plus a contrast, tap-size and label audit at each width and a keyboard pass.
- **Edge states.** I simulated these:
  - a mistyped or unknown code;
  - a room near 500 MB and an expired large file, by rewriting the server's messages in the test;
  - a dead connection, through a relay that silently stops passing data (Chrome's own offline mode doesn't drop an open WebSocket);
  - slow 3G (400 kbps, 400 ms latency);
  - a slow phone, by adding a 3 s delay to PBKDF2;
  - camera and clipboard permission denied;
  - a 400-line log and a 6000 × 4000 photo.
- **QR join** was tested end to end, with a fake camera fed the desktop's QR code.
- **Caveats:**
  - iPhone 15 here means Chrome with an iPhone screen and touch, not real Safari.
  - Timings are on localhost, so they show how much the app adds, not network latency.
  - The review ran before today's alignment fix, progress bar, Delete room and 7-day change. F-07 already counts the progress bar.

### Hard constraints: all pass

| Check | Result |
|---|---|
| Room link format | `…/#room=<CODE>`: the code is in the fragment, never in the path or query. |
| The code in any request | It never appeared in any URL, request body or WebSocket frame, from 5 browser contexts across the whole run. |
| Third-party requests | None. The only hosts contacted were the site and the room API (plus `data:`/`blob:`). CSP `default-src 'none'`, `connect-src` limited to the API, `referrer: no-referrer`. |
| KDF | PBKDF2-SHA256, 600,000 rounds (`index.html:987`). Every fix below leaves it as is. |

### Tap counts (the flows you asked for)

| Flow | Taps | Time to done (local) | Notes |
|---|---|---|---|
| Create a room (desktop) | 1 | 0.16 s to Live | Invite opens on its own when the room is empty. |
| Join by code (phone) | 2 + typing | 0.16 s | Lowercase and spaces are fine. |
| Join by link | 0 | 0.12 s | |
| Join by QR (phone) | 1 + camera permission | 2.6 s | The phone's camera app also works (opens the link). |
| Send text (phone) | 2 + typing | arrived in 70 ms | |
| Send the clipboard (phone, Paste) | **1** | 46 ms | |
| Send the clipboard (desktop, ⌘V anywhere) | **0** (one key) | instant | Best-in-class. |
| Send a photo (desktop, Attach) | 2 (incl. file picker) | 29 ms | |
| Send a 6 MB file (phone, 4 Mbps up) | 2 | 13.5 s | Now with a progress bar. |
| Copy a received clip | 1 | | |
| Delete a clip | 2 (tap, tap again to confirm) | | No dialog. Good. |
| Secret clip, sent then revealed | 4 | | |
| Come back later | 1 (tap the room in "Your rooms") | | |
| Leave the room | 1 | | Switching rooms means going home first: 2 taps. |
| Android share | 2 in the system sheet + 1 | | The room isn't the primary button (F-04). |

## The top 5 opportunities

> **Status (all five built):** F-01, F-02, F-04 and F-05 in full. F-03 in full: a spare code and key are made while the home page sits idle (kept only in the page's memory, never sent until **New room** is tapped, never used twice), the key is made while a code is typed, and pasting joins. Each has a page test.

1. **A dead connection says "Live" for over a minute (F-01).** Out of signal (a lift or a tunnel), a clip sent from the phone shows "Live" and "sending..." for **76 s**. Only then does the page notice and reconnect; the clip arrived after 79 s. This is the most common real-world failure for a "paste and go" app, and the user can't see it. Checking quickly after each send fixes it.
2. **Make the wait for the encryption key happen before anyone taps (F-03).** Derive a fresh code and key in the background when the home page loads, so **New room** opens at once even on an old phone. Start deriving as soon as a valid code is typed or pasted, and join on paste without a tap. The KDF stays the same; the wait just moves out of sight.
3. **On a phone, put the paste button first (F-02).** On a phone, the big blue button is a greyed-out **Send**, while **Paste**, the one-tap path, is a small text button. On a new device, a name prompt also pushes the composer down. Make Paste the primary button whenever the box is empty, and fold the name prompt into one line.
4. **Share sheet: one tap, not a choice to make (F-04).** "Send to which room?" shows your room as plain text and makes **New room** the blue button. Make each recent room a clear button (the latest one primary), and show what's being shared.
5. **A mistyped code says "This room is gone" and saves it (F-05).** A code that never existed is shown as "removed 30 days after last use", and it's added to "Your rooms". Say "No room with this code" and give a way to fix it. Remember a room only once it's confirmed.

## Findings

Severity: High (hurts the main job or misleads), Medium (friction, or a clear gap), Low (polish). Effort: S < half a day, M ≈ 1–2 days, L ≈ 3+ days.

| ID | Screen / flow | Issue | Why it matters | Fix | Severity | Effort | Privacy impact | File:line |
|---|---|---|---|---|---|---|---|---|
| F-01 | Sending, a bad connection | A connection that silently dies (no data either way) is noticed only after `QUIET_MS` = 60 s plus the 25 s ping interval: **76 s** in the test. Meanwhile the status says **Live** and the clip says "sending...". The browser's `offline` event isn't listened for either. | The app looks fine while it isn't working, and the clip arrives a minute late. Moving something across now is the whole point. | After any send, if the room hasn't echoed it within ~3 s, send a ping. No answer within ~3 s more: drop and reconnect (the outbox already resends). Listen for `offline` to show Offline at once. Status "Live" → "Checking..." while waiting on that ping. | High | S | None | `index.html:833`, `:1340-1360`, `:1521`, `:1561` |
| F-02 | Room, phone | The primary-coloured button is **Send**, disabled until you type. **Paste** (the 1-tap path) is a small text button. On a phone's first visit, the "Others in this room see this device as 'iPhone'. Keep / Rename" prompt is ~85 pt tall, wraps oddly (Rename on its own line, Keep on the right), and pushes the composer down; the clips list starts below the fold. | The common case on a phone is "I copied something, send it". The biggest target should do that. | When the box is empty, show **Paste** as the primary button, in the Send position. Once there's text, it becomes Send. Replace the name prompt with one line under the device chip: "Shown as iPhone · Rename". Keep the guessed name without asking (the prompt's Keep is a "Got it"). See sketch B. | High | S | None | `index.html:669-675`, `:645` (namePrompt) |
| F-03 | New room, join, older phones | PBKDF2 took 57 ms on this Mac. Older phones are likely 10–30× slower (an estimate; not measured on a device). During it, New room shows a dimmed "Opening..." and joining shows "Connecting", with no spinner. The page doesn't freeze (205 frames drew during a 3 s derivation). | The KDF is the deliberate slow step. It's fine for it to take time; it shouldn't feel like a hang or a broken button. | (a) On the home page, once idle, make a code and derive its key in the background. **New room** then only has to register the id, so it's instant. Throw the code away if it's never used. (b) Start `roomKeys()` as soon as the join box holds a valid code or link (on input or paste), before Join is tapped. (c) Join on paste of a valid link or code (saves a tap). (d) Say "Unlocking..." (not "Connecting") while the key is made, with a small spinner. | High | M | None: same KDF, same parameters. Making a code early means it sits in memory a little sooner and longer; it's never sent until used. | `index.html:991`, `:1309`, `:3383-3405`, `:3408` |
| F-04 | Android share → "Send to which room?" | Rooms show as plain rows (code and "opened just now"), not as buttons. The blue button is **New room** and Cancel sits beside it, though the likely choice is the room you just used. What's shared is described as "1 picture and some text", with no preview. | Share-sheet sends are the fastest way in from other apps; this screen is where they slow down. | Show each recent room as a full-width button, the most recent first and primary ("Send to Kitchen", with its code below). New room becomes a ghost button. Show a small preview: the thumbnail and the first line of the text or link. With only one room, consider sending straight away with an **Undo** toast (bigger idea F). | High | S | None (for the one-room auto-send, see F's trade-off). | `index.html:731-737`, `:3646-3672` |
| F-05 | Join with a wrong code | A well-formed code for a room that doesn't exist shows "Room closed" and "This room is gone. Rooms are removed 30 days after they were last used". It's also added to "Your rooms" (remembered before the server answers). The earlier "A room code is 10 letters..." toast was still showing over it. | A mistyped code reads as data loss ("my room was deleted"), and the wrong code stays in your list. | Copy: "No room with this code. Check it (codes use 3–9 and A–Y, no 0, O, 1 or I), or it may have been removed after 30 days unused." Add a "Try another code" button that goes back with the field filled. Call `rememberRoom` only after the first `synced`. Clear the old toast when the room opens. | Medium | S | None (the server can't and shouldn't tell "never existed" from "expired"; the copy covers both). | `index.html:1299`, `:3303`, `:3408` |
| F-06 | Coming back | Home shows "Your rooms" and opening one takes a tap. An installed app (`start_url: ./`) always opens on home. | Most visits are back to the same room; it should already be there. | When there's a recent room, show it on top as the primary button: "Continue in YX9AC GYMUY" (or its name), above New room / Join. Optionally, the installed app opens the last room directly. | Medium | S | Trade-off: on a shared or borrowed device, the last room is one tap (or zero) away for whoever picks it up. The list already does that; going straight in makes it more so. Default to the button, not auto-open. | `index.html:1255` (renderRecent) |
| F-07 | Big uploads | *(Done today.)* Files and pictures used to show only "sending 45%" for files, and the figure was wrong with two at once. | | A bar per clip, accurate for several at once, that doesn't stall at "saving...". | — | — | None | `index.html` sentShare / sendBar |
| F-08 | Tap targets (touch) | Below 24 px, the WCAG 2.2 AA minimum: the card pin **20×20**, **Reveal** 43×20, **Show all** 55×20, footer links 15–17 px tall, links in cards 18 px tall. Most icon buttons are 36×36: AA, but under Apple's 44 pt. | The pin is next to the title, so a mis-tap pins a clip for everyone. | On `(pointer: coarse)`, give these a 44 × 44 hit area with an invisible `::before` (no change to the look), and make the clip-header icons 40–44. | Medium | S | None | `index.html:519` (.pinmark), `:2536` (Reveal), `:2579` (Show all) |
| F-09 | Long text | Opening a 400-line log on the phone made an 18,685 pt tall card. You scroll past all of it to reach the next clip; the **Less** bar helps only once you find it. | Logs and code dumps are common clipboard content. | Cap an opened card at about 70 vh with its own scroll, and keep **Less** and **Copy** visible. Beyond ~200 lines, also offer **Save as .txt**. | Medium | S | None | `index.html:2556` (toggle), CSS `.grid .clip.open` |
| F-10 | Privacy explainer | The privacy dialog is 3,374 characters. The diagram is good, but the three facts that matter come after it, and you have to scroll on a phone. | Trust needs the gist in five seconds. Most people will never read all of it. | Start with 3 lines: "The code never leaves your devices." "The server stores only encrypted data, under an id it can't turn back into the code." "Anyone with the code can read and delete." Then a **How it works** disclosure (`<details>`) with the diagram and the rest. Drop **Got it** for a close button. | Medium | S | Positive: clearer. | `index.html:738-785` |
| F-11 | Sent / arrived feedback | The "Sent" toast shows when a clip is handed to the socket, not when the room has it, so it showed "Sent" with nothing getting through (F-01). The receiver gets an 1.8 s highlight and a "(1)" title badge only when the tab is hidden: no sound, no vibration, no "arrived" mark. | Both ends want to know it made it across. | Drop the toast and let the card say it: "sending… → ✓ sent" (a tick for 2 s, once the room echoes it). On the receiving device, a short "New from iPhone" toast with **Copy** in it: copying what just arrived in one tap, without finding the card. | Medium | S | None | `index.html:1573` (sentToast), `:2187` (arrived) |
| F-12 | Room nearly full | *(Done.)* At 482 of 500 MB, the meter reads "482 MB of 500 MB", same colour as at 1 MB. When a clip pushes old ones out, nothing says so. | The limit is met with no warning, and losing old clips silently looks like a bug. | Amber at 90% and red at 98%, with a tooltip and an aria-label saying what happens next. When the server trims, toast "2 oldest clips were removed to make room". The `deleted` message already arrives; mark it as a trim. | Medium | S (+S worker) | None | `index.html:3123` (usage), worker `room.ts` trim |
| F-13 | Offline and the installed app | The service worker caches nothing, so the installed app opened offline shows the browser's offline page. Slow 3G: 5.0 s to a usable home screen (204 KB uncompressed here; about 63 KB gzipped on GitHub Pages, about 1.6 s). | An installed app that shows a browser error page looks broken. | Network-first for the page: always try the network, and use a cached copy only when the network fails, with a banner "Offline: showing a saved copy of the app". Cache just `index.html` and the icons. | Low | S | Trade-off: offline, the device would run the last copy it fetched, which could be older than a security fix. Online, it always gets the latest, as now. No third parties either way. | `sw.js:21-25` |
| F-14 | Keyboard | ~~A grid text card's body shows no focus ring.~~ **Withdrawn:** the ring is drawn around the whole card (`.grid .clip.k-text:has(> .body:focus-visible)`). The audit checked only the inner element. Every control has a visible ring, and focus goes into dialogs and back. | | No change needed. | — | — | None | `index.html:424-425` |
| F-15 | Contrast | AA passes everywhere except the counts in the filter chips ("Everyone 9", 12 px: 4.04:1 dark, 4.07:1 light). | | Use `--muted` instead of `--faint` for the counts. | Low | S | None | `index.html:286` (`.fchip .n`) |
| F-16 | Installed app, dark | *(Done.)* The manifest's `theme_color`/`background_color` are light (#f2f5f9), so on Android the splash screen and title bar are light even in dark mode. The page's `<meta name="theme-color">` has a dark variant, but the manifest wins for the splash. | One white flash on every launch in dark mode. | Pick a neutral `background_color` (#0f1318 looks fine in both), or accept the flash. | Low | S | None | `manifest.webmanifest:9-10` |
| F-17 | Room code | The alphabet has no look-alikes (no 0 O 1 I L 2 Z 5 S 8 B). It's case-insensitive, ignores spaces and dashes, and shows as 5+5 in monospace; links and codes can be pasted alike. A mistyped character still gives a general error. | Mostly very good. | When a code has a character that's never used (O, 0, I, 1...), say which: "Codes don't use O. Did you mean Q?" | Low | S | None | `index.html:959` (codeFrom) |
| F-18 | Invite QR on desktop | The QR code is 132 px. It scanned in 2.6 s here; an older phone camera at arm's length may struggle. | | 168–180 px on wide screens. There's room beside the link. | Low | S | None | `index.html:297` |

Checked and fine:
- **Camera denied:** a clear toast ("The camera wasn't allowed. Allow it for this site to scan, or type the code.").
- **Clipboard denied:** a clear toast that points to the box.
- **Expired big file:** a struck-through name with "Deleted after 7 days unused, to free up space".
- **The 20 MB limit:** in the Attach tooltip and in the error.
- **Dark theme:** consistent across all screens.
- **Labels:** no unlabelled controls at any width.
- **Safe areas:** `viewport-fit=cover` plus `env(safe-area-inset-*)` padding.
- **Service-worker updates:** nothing to update, since the page is never cached.

## Quick wins (each well under a day)

> **Status:** all built, with page tests.

1. **F-01:** a fast check after each send, plus the `offline` listener.
2. **F-02:** Paste as the primary button when the box is empty, and a one-line name prompt.
3. **F-03 (b, c):** start deriving the key while the code is typed, and join on paste.
4. **F-05:** honest copy for an unknown code; remember a room only once it's confirmed.
5. **F-04:** recent rooms as real buttons in the share picker.
6. **F-08:** 44 px hit areas on touch for the pin, Reveal and Show all.
7. **F-15:** contrast of the filter-chip counts. (F-14 turned out not to be a problem.)

## Bigger ideas, with sketches

**A. A room that's ready before you tap (F-03a).**

```
home page loads ──idle──▶ code = randomCode(); keys = roomKeys(code)   (kept in memory only)
tap "New room" ─────────▶ POST /rooms {id}  ─▶ go(code)                (≈ one round trip)
code never used ────────▶ dropped with the page; nothing was sent
```

**B. The phone composer, paste first (F-02).**

```
┌──────────────────────────────────────┐
│ YX9AC GYMUY ⧉   iPhone (you) · Mac   │   ← one line; "Shown as iPhone · Rename" under it once
├──────────────────────────────────────┤
│ [ Type or paste here               ] │
│ +Title  Secret  Attach   [ ⎘ Paste ] │   ← big primary button while the box is empty
│                          [ ↑ Send  ] │   ← it becomes this once there's text
└──────────────────────────────────────┘
```

**C. "Arrived on Mac" ticks.** Each device sends a tiny `got {id}` when a clip arrives, and the room passes it on. The sender's card shows "✓ Mac", or "✓ 2 devices". This answers "did it get there?" without looking at the other screen. *Privacy:* the server learns which connection received which clip id, which it already knows from delivering it; the contents stay encrypted. Effort M (worker plus page).

**D. "Paste to …" from the home screen.** With a recent room, home shows **Paste to Kitchen**: one tap reads the clipboard, opens the room and sends. From the app icon to sent is 2 taps on a phone. Effort S–M. Same trade-off as F-06.

**E. An offline copy of the app (F-13).** Network first, cache as fallback. Effort S. The trade-off is in F-13.

**F. One-room share, straight away.** Shared from another app with only one recent room: send at once and show "Sent to Kitchen · Undo" for 4 s. *Trade-off:* it could send into a room others share before you notice; Undo (a delete) covers most of that. Make it a setting if in doubt. Effort S.

### Features worth adding, by value and complexity

| Feature | Value | Complexity | Note |
|---|---|---|---|
| Fast dead-connection check (F-01) | High | Low | |
| Room ready before you tap (A) | High | Low–Med | |
| Paste first on phones (B) | High | Low | |
| One-tap share target (F-04, F) | High | Low | |
| "Arrived on Mac" ticks (C) | Med–High | Med | |
| Copy from the "arrived" toast (F-11) | Med | Low | |
| "Paste to …" from home (D) | Med | Low–Med | |
| Offline app copy (E) | Med | Low | Trade-off noted. |
| Trim notice, near-full colours (F-12) | Med | Low | |
| Text expiry option ("delete after 1 h") per clip | Med | Med | Good for secrets; the server enforces it. |
| Push notification when a clip arrives and the app is closed | Med | High | Needs a push service: a third party (Apple/Google push) unless it's done carefully. It conflicts with "no third-party requests"; leave it out. |

## Final review (9 December 2026)

This pass started again from the home page. The scripts captured every screen at 375, 768 and 1440 px, in light and dark: 161 shots, in `ux-review/final/`. They covered:
- first run and returning;
- an empty room and a full one, in list and grid;
- a long text opened, a secret revealed, and editing;
- search and filters;
- every dialog and the picture viewer;
- a nearly full room, offline, and a code with no room.

Each shot was also checked automatically for:
- sideways scrolling;
- controls off screen;
- controls on top of each other;
- clipped text;
- small touch targets.

**What holds up:**
- No third-party requests: only the page and the room server were contacted.
- No page errors.
- Light and dark match on every screen.
- Every dialog fits a 375 px phone.
- The fixes from the first review all show as intended:
  - Paste first on phones;
  - the one-line name prompt;
  - the unknown-code screen;
  - the red meter at 492 MB, with a tooltip and an `aria-valuetext` saying what happens next;
  - the dark manifest colours.

**Trade-off in F-16:** an installed app's splash screen is now dark for everyone. People in light mode see a brief dark splash before the light page. That flash is shorter and less glaring than the white one dark-mode users saw before.

### New findings

| # | Severity | What | Where | Fix |
|---|---|---|---|---|
| G-01 | **High** | *(Done.)* A code with no room, on a 375 px phone, makes the page scroll **26 px sideways** and pushes the theme button off screen. The wide "No such room" pill doesn't fit beside the name. The same screen also shows **Delete room** and the room's "Anyone with the room code…" note, for a room that doesn't exist. "Reconnecting" is as long, so it probably overflows too. | `17-unknown-code-375-*.png` | Hide the room footer (note and Delete room) when there's no room. At ≤400 px, drop the "Clipboard" word beside the logo while the pill shows anything but Live, or shorten the pill. Add a page test for no sideways scroll in every state. |
| G-02 | Medium | *(Done.)* While searching on a phone, the heading "Clips 1 of 9" wraps, leaving "9" alone on a second line. | `08-search-375-*.png` | `white-space: nowrap` on the heading, or "1/9" on narrow screens. |
| G-03 | Medium | *(Done.)* The header doesn't stay at the top, so in a long room you lose sight of Live, Checking or Offline as soon as you scroll. A clip you send while offline says "sending...", but nothing at the top of the screen says why. | `15b-offline-scrolled-*` | Make the header sticky (it's short), or show a slim sticky bar only while not Live. |
| G-04 | Low | *(Done.)* In the grid, a picture's or PDF's main button loses its label: Copy and Save become icon-only. Text and zip cards keep "Copy" and "Save" in the same spot, so the button looks like a different control from card to card. | `03-room-list-768-light.png`, `04-…-375` | Keep the label and drop a less-used icon into a "⋯" menu, or keep every card's main button icon-only in the grid. |
| G-05 | Low | *(Done.)* A long text in a grid card is cut through a line: the tops of the next line's letters show under the fade. | `05-room-grid-full-1440-*` | Clamp to whole lines (`-webkit-line-clamp`) instead of a fixed height. |
| G-06 | Low | *(Done.)* A long link breaks badly: a lone "-" on its own line and "Clipboard_A / PI" at 1440 px; four lines on a phone. | `05-…-1440`, `04-…-375` | In cards, show the host in bold and the path shortened with an ellipsis. The full link stays in the title and in Copy. |
| G-07 | Low | ~~Withdrawn.~~ List pictures are already capped at 380 px, under half a phone screen; the 3× screenshot made it look taller. In the list on a phone, a tall picture (900×1400) fills about 1.5 screens, so you scroll a long way to reach the next clip. | `14-nearly-full-375-light.png` (old shot) | Cap list pictures at about 70% of the screen's height; View shows the whole picture. |
| G-08 | Low | *(Done.)* A tablet (768 px, touch) gets the desktop composer: a small Paste and a big Send, greyed out. The reason for Paste first (F-02) applies there too. | `03-room-list-768-*` | Put Paste first on touch screens (`pointer: coarse`), not only at ≤480 px. |
| G-09 | Low | *(Done.)* On touch, **Forget** (Your rooms), **More about privacy** and the footer links are 15–17 px tall. | audit | Give them the same 44 px hit area as the pin. |
| G-10 | Nit | *(Done.)* Editing a clip shows its title twice: in the card's heading and in the title box below it. | `07-editing-*` | Hide the heading's title while editing. |

**Status:** G-01 to G-06 and G-08 to G-10 are fixed, each with a page test where it can be checked, and the screens shot again. G-07 is withdrawn.

How some were done:
- **G-03:** the header now stays at the top, and shows a frosted backdrop across the full width only once the page has scrolled.
- **G-04:** on a narrow card, a picture's Save and Full size, a link's Open and a PDF's View leave the card's foot. Each is still one tap away: on the picture (the viewer has them), on the link, or on the PDF itself, which now opens when tapped.
- **G-06:** a link shows its site in bold, then its path on one line, ending in "…".

**Not a bug:** the faded blue Paste in `15b-offline-scrolled-375-light.png` was only caught mid-fade. Its colour has a 0.15 s transition.

**Still open from the first review:**
- F-06: reopen the last room;
- F-09: very long text on phones;
- F-10: shorter privacy dialog;
- F-11: "Sent" only once the room has it;
- F-13: offline copy of the app;
- F-18: bigger QR code.

**Suggested order:**
1. G-01: a real layout bug, on a screen a mistyped code leads straight to.
2. G-02 and G-03: small, and seen every day.
3. G-04 to G-09: one polish pass.

## Screenshots

In `ux-review/screenshots/`:
- `01`–`44`: the flows, numbered in order.
- `m-*`: the width and theme matrix (`m-<screen>-<375|768|1440>-<dark|light>`).

The useful ones by finding:

| Finding | Screenshots |
|---|---|
| F-01 | `36-dead-connection-iphone15.png`, `36b-dead-noticed-iphone15.png` |
| F-02 | `05-room-joined-iphone15.png`, `10-bigfile-sending-iphone15.png` |
| F-03 | `38-slow-kdf-new-room-iphone15.png`, `39-slow-kdf-joining-iphone15.png` |
| F-04 | `30-share-pick-iphone15.png` |
| F-05 | `32-mistyped-code-iphone15.png`, `33-unknown-room-iphone15.png` |
| F-09 | `18-long-text-iphone15.png`, `19-long-text-open-iphone15.png` |
| F-10 | `m-security-375-dark.png` |
| F-12, expired file | `40-near-full-and-expired-1440.png`, `41-expired-file-iphone15.png` |
