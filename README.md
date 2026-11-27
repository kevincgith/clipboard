# Clipboard

Paste on one device, see it on the other. Open a room, join it on your other device with its 6-character code (or the link), and anything you paste shows up on every device in the room straight away.

- **Paste anywhere** on the page (⌘V / Ctrl+V) and it's sent at once: text, an image or a file. Text pasted into the box waits for **Send** (⌘Enter / Ctrl+Enter), so you can edit it first. **Paste** reads your clipboard and sends it (the browser may ask first); on a phone that's the one-tap way. **Attach** picks a photo or any file, and files can be dragged onto the page.
- **Files.** Any file up to 20 MB. Pictures (PNG, JPEG, WebP, GIF) show in the room; anything else shows as a card with its name and size, and each device downloads it when someone taps **Download**.
- **Copy** puts a clip on this device's clipboard (images as PNG). **Save** downloads an image; a clip that's just a link gets **Open**; tap an image to see it full size. **Clear all** deletes every clip in the room, for everyone.
- **Who's here.** Each device has a name (guessed from the device, changed at the foot of the page). The room shows which other devices have it open, and each clip who sent it.
- **Reconnects by itself.** A clip sent while the connection is down waits and goes when it's back, once.
- **Limits.** Text up to 256 KB; files up to 20 MB. Pictures up to about 660 KB as sent: bigger ones are shrunk before sending (WebP, or JPEG where the browser can't make WebP). A room keeps its newest 30 clips (500 MB in all) and up to 20 devices, and all rooms together keep to 3 GB.
- **Privacy.** There are no accounts: anyone with the room code can see and delete what's in it, so don't paste passwords. Clips are deleted 24 hours after they're posted; a room 30 days after it was last used. Your rooms are listed on the home screen of each device that opened them (Forget takes one off the list; the room itself stays).

The page is a single `index.html` served by GitHub Pages at <https://app.kevinlhc.com/clipboard/>. Rooms live on a small Cloudflare Worker in [`worker/`](worker/README.md): one Durable Object per room, kept in step over WebSockets.

## License

MIT, see [LICENSE](LICENSE).
