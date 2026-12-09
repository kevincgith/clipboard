# clipboard-room

The server behind Clipboard's rooms: a Cloudflare Worker with one Durable Object per room. Rooms are
end-to-end encrypted: this server only ever sees a room's id (derived from its code in the browser) and
ciphertext. Each room
keeps its clips in its own (SQLite-backed) storage, and every device that has it open holds a WebSocket
to it, accepted with the Hibernation API, so a quiet room costs nothing while it waits. It runs on the
Workers free plan. Built the same way as `marksix-pool`.

```
src/index.ts   routes: make a room, look one up, open its WebSocket, download a file; the Origin check; rate limits
src/room.ts    Room, the Durable Object: stores each clip, sends it to everyone, serves files, expiry
src/budget.ts  Budget, one Durable Object: how much all rooms hold together, so Clipboard stays under 3 GB
src/model.ts   what a page may send, and the checks on it (pure)
test/          tests run inside the Workers runtime against the real Durable Object
```

## Why a Durable Object

Every device in a room needs to hear a clip the moment it's pasted, and a device that joins later needs
the clips so far. A Durable Object is one instance per room that holds the open sockets and the room's
storage together, so it can store a clip and send it to everyone in one step. (Workers KV is eventually
consistent and has no sockets; polling a database wouldn't be instant.)

## How it works

- **Ids, not codes.** The page makes a room's 10-character code itself and keeps it: it derives the
  room's id from it (PBKDF2-SHA256, 600,000 rounds, then HKDF; 32 hex characters) along with the AES-GCM
  key, and only the id comes here. Old 6-character rooms, which held readable clips, wipe themselves
  the next time they wake.
- `POST /rooms` with `{"id":"<32 hex>"}` answers `201`, or `409` if that id is taken (the page picks
  another code).
- `GET /rooms/<id>` answers `{code, devices, full}`, or `404`.
- `GET /rooms/<id>/ws` is the WebSocket. On connecting the page is sent
  `{"t":"room","you","peers","ttl","bytes","maxBytes"}` (`you`: this connection's id; `peers`: `[{id, name}]`,
  names encrypted; `bytes`: what the room's clips take, the figure `MAX_ROOM_BYTES` limits, out of
  `maxBytes`), then each clip, oldest first, then `{"t":"synced"}`.
- **Binary messages**, both ways, are a 4-byte big-endian length, that many bytes of JSON, then a body.
- A page sends:
  - a clip, as a binary message: `{"t":"clip","nonce","meta","inline"}` then its encrypted body.
    `meta` is base64 of the encrypted description (text / picture with its type and size / file with
    its name and type). `inline` bodies (text, pictures; up to 1 MiB) are sent on to every device; others
    (files; up to 20 MiB) are kept in 1 MiB rows (a row can be at most 8 MB; a message the room receives
    at most 32 MiB) and downloaded on request.
  - `{"t":"name","name"}` the device's name, encrypted (base64).
  - an edit, as a binary message: `{"t":"edit","id","meta"}` then a new encrypted body, or none to keep
    the body. It replaces the clip's meta (a title, or a file's name) and, for an inline clip, its body,
    in place and under the same id; everyone is sent the clip again. A file can be renamed, not changed.
    When it goes is unchanged.
  - `{"t":"delete","id"}` and `{"t":"clear"}`.
- Every device, the sender included, then gets each clip as a binary message
  `{"t":"clip","clip":{id, meta, inline, size, by, from, at, nonce}}` plus the body when it's inline;
  or `{"t":"deleted","ids"}`, `{"t":"cleared"}`, `{"t":"peers","peers"}`, and after every change
  `{"t":"usage","bytes"}` (how full the room is now). Pins and secrets are flags inside a clip's
  encrypted meta, set with an edit: the server can't tell them apart from any other edit. `nonce` is the sender's own id
  for a clip: one sent again with the same nonce (after a dropped connection) isn't added twice.
- A message that can't be taken (empty, too big, over the rate) is answered
  `{"t":"error","message","for?","id?","nonce?"}`; malformed ones are too, and the socket stays open.
  `for` is what was refused ("clip", "edit", "title", "name", "delete", "clear"), with an edit's clip
  `id` and a clip's `nonce`, so the page undoes only that (not, say, a rename still waiting).
  `{"t":"ping"}` is answered `{"t":"pong"}` without waking the room.
- `GET /rooms/<id>/files/<clip>` (from an allowed page) is a file's encrypted bytes, streamed from its
  rows, as `application/octet-stream` with `Content-Disposition: attachment` and `nosniff`. The page
  decrypts it and saves it under its real name.
- There are no accounts: anyone with the code may read and delete anything in the room.
- Only pages in `ALLOWED_ORIGINS` (and localhost) may use it. Per address, 10 rooms a minute may be made
  and 30 lookups or connections a minute opened, and 120 files a minute downloaded; each connection may
  send bursts of 20, then 3 a second. Up to 20 connections per room.
- A room keeps up to 2000 clips (`MAX_CLIPS`) and 500 MB in all, of which text and pictures (clips kept
  in the room's rows rather than as files) may be 100 MB; past any of these its oldest go. A clip's size
  counts its encrypted details and sender as well as its body, and each room counts 64 KB just for
  existing, so empty rooms count too. An edit that makes a clip bigger is held to the same limits.
  All rooms together keep to 3 GB (`src/budget.ts`): the
  account's 5 GB of Durable Object storage on the free plan is shared with marksix-pool and the MJ worker,
  and filling it would stop them saving too. A file that would go over is refused ("Clipboard is out of
  space right now"). So nobody can fill it for everyone: rooms made in the last day may use only the first
  2.5 GB (the last 500 MB is kept for rooms already in use), and each network address may send 500 MiB
  and make 50 rooms a day. The budget keeps addresses only as a hash with the day in it, and lets each
  day's go the next day; a connection's address is read from `CF-Connecting-IP` when it opens. A clip over 5 MiB as stored (`BIG_CLIP_BYTES`: a file) has its body deleted once
  the room has gone 7 days without being opened or posted to; the clip stays, with its encrypted meta and size 0, so pages can say it was removed
  to free up space. Smaller clips stay as long as the room. A room, with everything in it, is removed 30
  days after it was last opened or posted to (never while someone has it open).

## Local development

```bash
cd worker
npm install
npm run dev        # http://localhost:8788
```

Serve the page from the repo root (for example `python3 -m http.server 8791`) and open
<http://localhost:8791/>: on localhost the page talks to `http://localhost:8788`, anywhere else to
`https://clipboard-api.kevinlhc.com`. Rooms made under `wrangler dev` live in `worker/.wrangler/`. Two
browser tabs on the same room stand in for two devices.

## Tests

```bash
npm test           # in worker/
npm run typecheck
```

## Deploying

`kevinlhc.com` is on Cloudflare, so the Worker is served at `clipboard-api.kevinlhc.com` as a Custom
Domain (`routes` in `wrangler.jsonc`): Cloudflare makes the DNS record and certificate on the first
deploy. Check nothing in the kevinlhc.com DNS records already uses `clipboard-api`, then:

```bash
cd worker
npx wrangler login   # once, if not already logged in
npm run deploy
curl https://clipboard-api.kevinlhc.com/health   # ok
```

The page deploys with GitHub Pages (Settings > Pages: deploy from `main`, root). Deploy the Worker first
when a change touches both.
