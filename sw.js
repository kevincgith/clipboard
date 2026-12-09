// Clipboard. Copyright (C) 2026 Kevin Chan. https://github.com/kevincgith/clipboard
// Licensed under the GNU AGPL-3.0 only (see LICENSE), with an added term under its
// section 7(b): copies must keep the visible "Made by Kevin Chan" credit (see NOTICE).

// Clipboard's service worker. It does one thing: on Android, once Clipboard
// is installed, sharing something to it from another app (a photo, a file,
// a link) arrives here as a form post. This keeps what was shared, on this
// device only, and opens the page, which asks which room to send it to and
// then deletes it.
//
// It never keeps or serves the page or any of its code: every other request
// goes to the network as if it weren't here, so each visit loads the page
// fresh from the site.
"use strict";

const SHARE_CACHE = "clipboard-share";

self.addEventListener("install", (e) => {
  self.skipWaiting();
  // Where the browser can be told so (Chrome 123 on), it sends every GET
  // (the page loading, its icons) straight to the network without even
  // starting this worker: only a share, a POST, comes here. (Elsewhere,
  // the fetch handler below lets them go just the same, a little later.)
  try {
    if (e.addRoutes) e.waitUntil(e.addRoutes({ condition: { requestMethod: "GET" }, source: "network" }).catch(() => {}));
  } catch {
    // not understood: as before
  }
});
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (e) => {
  if (e.request.method !== "POST") return;
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin || !url.searchParams.has("share")) return;
  e.respondWith(keep(e.request));
});

async function keep(request) {
  const back = new URL("./?shared", self.registration.scope).href;
  try {
    const form = await request.formData();
    // A new share replaces one never sent.
    await caches.delete(SHARE_CACHE);
    const cache = await caches.open(SHARE_CACHE);
    const field = (k) => (typeof form.get(k) === "string" ? form.get(k).trim() : "");
    // Apps share a link in "url", in "text", or both: once is enough.
    const link = field("url"), text = field("text");
    const body = [text, link && !text.includes(link) ? link : ""].filter(Boolean).join("\n");
    await cache.put("share/meta", new Response(JSON.stringify({ title: field("title"), text: body }), { headers: { "Content-Type": "application/json" } }));
    let i = 0;
    for (const f of form.getAll("files")) {
      if (!(f instanceof File) || !f.size) continue;
      await cache.put(`share/file/${i++}`, new Response(f, { headers: { "Content-Type": f.type || "application/octet-stream", "X-Name": encodeURIComponent(f.name || "") } }));
    }
  } catch {
    // Nothing kept: the page opens as usual.
  }
  return Response.redirect(back, 303);
}
