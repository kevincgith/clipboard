# End-to-end tests

Clipboard's page in a real browser (the Mac's own Google Chrome), against the real Worker under
`wrangler dev`, with two or more "devices" (browser contexts) in each room.

```bash
cd e2e
npm install
npx playwright test
```

Nothing is downloaded: the tests use the installed Google Chrome (`channel: "chrome"`), so don't run
`npx playwright install`. `worker/` needs its own `npm install` first (for `wrangler`).

Playwright starts two servers (and reuses ones already running, outside CI):

- the Worker: `wrangler dev --port 8788`, with a fresh store in a temporary folder each run;
- the page: `python3 -m http.server 8790` from the repository's root, opened at `http://localhost:8790/`
  (from localhost, the page talks to `http://localhost:8788`).

Port 8788 must be free (or running this Worker).

The tests run one at a time, and each room made and each connection opened waits its turn at a gate
(`tests/support/gate.ts`): every browser here is one address, and the server lets an address make 10
rooms and open 30 connections a minute. A full run takes a few minutes for that reason.

Every WebSocket frame (both ways) and HTTP request is captured (`tests/support/app.ts`), and each spec
file checks at the end that nothing typed in it (texts, titles, file names and contents, device and room
names, room codes) ever reached the server readable. `tests/privacy.spec.ts` does the same in one room
on purpose.

| File | What it covers |
| --- | --- |
| `home.spec.ts` | Home page: New room, joining by code or link, Your rooms and Forget, How it works, the privacy box, theme, the footer credit |
| `sending.spec.ts` | Send and ⌘/Ctrl+Enter, titles, Paste button, pasting on the page, Attach, drop, pictures, Full size, long text as .txt, duplicates |
| `clip-actions.spec.ts` | Copy, Download, View (PDF), Open (links), Edit and Rename, Delete (second tap), Clear all |
| `pins-and-secrets.spec.ts` | Pinning (the pin button and the editor), secret clips |
| `browsing.spec.ts` | Search, kind and sender chips, order and layout buttons, opened long text, the picture viewer |
| `room.spec.ts` | Invite (link and QR code), the code button, who's here, device names, the room's name, the size bar |
| `export.spec.ts` | Export: text only, mixed (zip), secrets |
| `connection.spec.ts` | Reconnecting after the server drops, clips sent meanwhile, a room that's gone, old codes |
| `scan.spec.ts` | Scanning a room's QR code (a canvas stands in for the camera), and no Scan button where it can't |
| `phone.spec.ts` | A phone (375 × 812, touch) in a room with a computer |
| `privacy.spec.ts` | Nothing readable reaches the server; the page won't run in a frame |
