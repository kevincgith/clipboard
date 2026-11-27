# clipboard-room

The server behind Clipboard's rooms: a Cloudflare Worker with one Durable Object per room. Each room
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

- `POST /rooms` answers `201 {"code":"KQF39E"}`. Codes are 6 characters from
  `34679ACDEFGHJKMNPQRTUVWXY`, in any case.
- `GET /rooms/<CODE>` answers `{code, devices, full}`, or `404`.
- `GET /rooms/<CODE>/ws` is the WebSocket. On connecting the page is sent
  `{"t":"room","code","you","peers","ttl"}` (`you`: this connection's id; `peers`: `[{id, name}]` of
  everyone connected), then each clip, oldest first, as `{"t":"clip","clip":…}`, then `{"t":"synced"}`.
- A page sends:
  - `{"t":"name","name"}` the device's name (up to 30 characters; sent first after connecting).
  - `{"t":"text","nonce","text"}` text, up to 256 KB of UTF-8.
  - `{"t":"image","nonce","mime","w","h","data"}` an image: PNG, JPEG, WebP or GIF, base64, up to
    900,000 characters (so the message stays under 1 MiB). Its first bytes must match `mime`.
  - A file, as a **binary** message: a 4-byte big-endian length, that many bytes of JSON
    `{"t":"file","nonce","name","mime"}`, then the file itself (1 byte to 20 MB). The room keeps it in
    1 MiB rows (a row can be at most 8 MB; a message the room receives at most 32 MiB) and sends
    everyone a `file` clip, without the bytes.
  - `{"t":"delete","id"}` and `{"t":"clear"}`.
- Every device, the sender included, then gets `{"t":"clip","clip":{id, kind, text | mime+data+w+h |
  name+mime+size, by, from, at, nonce}}`, `{"t":"deleted","ids"}`, `{"t":"cleared"}`, or `{"t":"peers","peers"}`. `nonce`
  is the sender's own id for a clip: a clip sent again with the same nonce (after a dropped connection)
  isn't added twice, its sender just gets it back. Put `nonce` before the text in the JSON.
- A message that can't be taken (empty, too big, not an image, over the rate) is answered
  `{"t":"error","message","nonce?"}`; malformed ones are too, and the socket stays open.
  `{"t":"ping"}` is answered `{"t":"pong"}` without waking the room.
- `GET /rooms/<CODE>/files/<id>` (from an allowed page) is a file's bytes, streamed from its rows, always as
  `application/octet-stream` with `Content-Disposition: attachment` and `nosniff`, so nothing uploaded can
  run on this domain.
- There are no accounts: anyone with the code may read and delete anything in the room.
- Only pages in `ALLOWED_ORIGINS` (and localhost) may use it. Per address, 10 rooms a minute may be made
  and 30 lookups or connections a minute opened; each connection may send bursts of 20, then 3 a
  second. Up to 20 connections per room.
- A room keeps its newest 30 clips, 500 MB in all. All rooms together keep to 3 GB (`src/budget.ts`): the
  account's 5 GB of Durable Object storage on the free plan is shared with marksix-pool and the MJ worker,
  and filling it would stop them saving too. A file that would go over is refused ("Clipboard is out of
  space right now"). A clip is deleted 24 hours after it was posted; a room
  with no clips left, 30 days after it was last opened or posted to (never while someone has it open).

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
