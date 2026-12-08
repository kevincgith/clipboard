# Clipboard

Paste on one device, see it on the other. Open a room, join it on your other device with its 10-character code (or the link), and anything you paste shows up on every device in the room straight away. Everything is end-to-end encrypted.

- **Paste anywhere** on the page (⌘V / Ctrl+V) and it's sent at once: text, an image or a file. Text pasted into the box waits for **Send** (⌘Enter / Ctrl+Enter), so you can edit it first. **Paste** reads your clipboard and sends it (the browser may ask first); on a phone that's the one-tap way. **Attach** picks photos or files, and files can be dragged onto the page, several at once (each its own clip). Pasting the same thing again (or holding ⌘V down) while it's still in the room sends it once.
- **Files.** Any file up to 20 MB. Pictures show in the room; anything else shows as a card with its name and size, and each device downloads it when someone taps **Download**.
- **Full-size photos.** A picture too big to show as it is (over about 1 MB) is shown as a smaller copy, and the original goes along too: **Full size** downloads it exactly as sent (up to 20 MB). Deleting the picture deletes both.
- **Edit** changes a text clip or gives any clip a title, right on its card; a file can be renamed. **Delete** asks for a second tap. Each clip shows how long ago it came and the time, to the minute.
- **Export** (the arrow by Clips) saves everything, decrypted, to your device: a zip of every file and picture (full size where the room has the original) with "Text clips.txt" holding the text clips. A room with only text asks: one .txt, or a zip with a file per clip.
- **Name the room** (tap "Name" by the code): everyone in it sees the name, encrypted like the clips.
- **Copy** puts a clip on this device's clipboard (images as PNG). **Save** downloads an image; a clip that's just a link gets **Open**; tap an image to see it full size. **Clear all** deletes every clip in the room, for everyone.
- **Who's here.** Each device has a name (guessed from the device, changed at the foot of the page). The room shows which other devices have it open, and each clip who sent it.
- **Reconnects by itself.** A clip sent while the connection is down waits and goes when it's back, once.
- **Limits.** Text up to 256 KB; files up to 20 MB. Pictures are shown at up to about 1 MB: bigger ones are shown as a smaller copy (WebP, or JPEG where the browser can't make WebP), with the original kept for **Full size**. A room holds up to 2000 clips and 500 MB, of which text and pictures may be 100 MB (past that, its oldest clips go) and up to 20 devices, and all rooms together keep to 3 GB.
- **End-to-end encrypted.** The room code is the key, and it never leaves your devices (in a link it's after the `#`, which browsers don't send to any server). Each browser stretches the code with PBKDF2-SHA256 (600,000 rounds) into a secret, and from that derives an AES-GCM-256 key and the room's id (HKDF). Only the id goes to the server. Text, pictures, files, file names and types, and device names are all encrypted before they leave the browser, so the server (Cloudflare) only ever stores and relays ciphertext. What it can still see: the room id, devices' IP addresses, when things are sent, how big they are, and how many devices are in a room.
- **Privacy.** There are no accounts: anyone with the room code can read and delete what's in it, so share it only with people you trust. Clips stay until their room is removed, 30 days after it was last used, except files over 5 MB, which are deleted 7 days after they're sent (a note with the name stays in their place). Your rooms are listed on the home screen of each device that opened them (Forget takes one off the list; the room itself stays). The page is served by GitHub Pages: the encryption is only as trustworthy as the page's code, so that repository is part of what you trust.

The page is a single `index.html` served by GitHub Pages at <https://app.kevinlhc.com/clipboard/>. Rooms live on a small Cloudflare Worker in [`worker/`](worker/README.md): one Durable Object per room, kept in step over WebSockets.

## License

MIT, see [LICENSE](LICENSE).
