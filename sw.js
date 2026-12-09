/* =========================================================
   RAMPUR FREE TUITION - SERVICE WORKER

   Job of this file: make the APP SHELL (html/css/js/icons and
   the CDN libraries it depends on) available offline.
   It does NOT cache Supabase API responses - application data
   lives in IndexedDB (see offline-core.js), not the SW cache.

   Bump CACHE_NAME whenever any shell file changes so old
   clients pick up the new version instead of staying stuck
   on stale cached JS/CSS.
   ========================================================= */

const CACHE_NAME = "rampur-free-tuition-v36";

const APP_SHELL = [
    "./",
    "./index.html",
    "./manifest.json",
    "./style.css",
    "./script.js",
    "./offline-core.js",
    "./absence-streak.js",
    "./icons/icon-192.png",
    "./icons/icon-512.png",
    "./icons/badge-96.png"
];

// External dependencies the app cannot run without. Cached on a
// best-effort basis - if the CDN is briefly unreachable during
// install, the rest of the shell still gets cached.
const EXTERNAL_SHELL = [
    "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2",
    "https://cdn.jsdelivr.net/npm/eruda"
];

self.addEventListener("install", event => {

    event.waitUntil(
        caches.open(CACHE_NAME).then(async cache => {

            // Local files: fail loudly if any of these are missing,
            // since a broken app shell is worth knowing about.
            await cache.addAll(APP_SHELL);

            // External CDN files: best effort, never block install.
            await Promise.allSettled(
                EXTERNAL_SHELL.map(url =>
                    fetch(url, { mode: "cors" })
                        .then(response => {
                            if (response && response.ok) {
                                return cache.put(url, response);
                            }
                        })
                        .catch(() => { /* offline during install - fine, skip it */ })
                )
            );
        })
    );

    self.skipWaiting();
});

self.addEventListener("activate", event => {

    event.waitUntil(
        caches.keys().then(names =>
            Promise.all(
                names
                    .filter(name => name !== CACHE_NAME)
                    .map(name => caches.delete(name))
            )
        )
    );

    self.clients.claim();
});

function isSupabaseRequest(url) {
    return url.includes(".supabase.co");
}

// This app's own code - must never go stale for long. Network-first so an
// online teacher always runs the version you just deployed; only falls
// back to the cached copy when there's no network at all.
const CORE_APP_FILES = ["/script.js", "/offline-core.js", "/style.css"];

function isCoreAppFile(url) {
    return CORE_APP_FILES.some(name => url.endsWith(name));
}

self.addEventListener("fetch", event => {

    const request = event.request;
    const url = request.url;

    // Never let the Service Worker touch Supabase traffic - that's
    // live application data, not app shell, and must always hit
    // the network (or fail fast so the app's own offline-queue
    // logic can take over).
    if (isSupabaseRequest(url)) {
        return;
    }

    if (request.mode === "navigate") {
        // Network-first for the page itself, so a teacher who IS
        // online always gets the latest shell; falls back to the
        // cached shell the moment the network is unavailable.
        event.respondWith(
            fetch(request)
                .then(response => {
                    const copy = response.clone();
                    caches.open(CACHE_NAME).then(cache => cache.put("./index.html", copy));
                    return response;
                })
                .catch(() => caches.match("./index.html"))
        );
        return;
    }

    if (isCoreAppFile(url)) {
        // Network-first: always try to get the latest script.js/
        // offline-core.js/style.css when online, so a fresh GitHub
        // deploy is picked up on the very next load instead of one
        // session later. Offline (or a failed fetch) falls back to
        // whatever was last cached.
        event.respondWith(
            fetch(request)
                .then(response => {
                    if (response && response.ok) {
                        const copy = response.clone();
                        caches.open(CACHE_NAME).then(cache => cache.put(request, copy));
                    }
                    return response;
                })
                .catch(() => caches.match(request))
        );
        return;
    }

    // Everything else (icons/manifest/CDN libs): cache-first, and
    // opportunistically refresh the cache when a network fetch
    // does succeed, so the next offline session has the latest copy.
    // These change rarely, so the small staleness window is an
    // acceptable trade for faster loads.
    event.respondWith(
        caches.match(request).then(cached => {
            const networkFetch = fetch(request)
                .then(response => {
                    if (response && response.ok) {
                        const copy = response.clone();
                        caches.open(CACHE_NAME).then(cache => cache.put(request, copy));
                    }
                    return response;
                })
                .catch(() => cached);

            return cached || networkFetch;
        })
    );
});

/* =========================================================
   WEB PUSH NOTIFICATIONS (Stage 3 - client foundation only)

   No server-side scheduler exists yet (that's a later stage) - this
   only displays a notification if/when some future process sends a
   real Web Push message to a subscription created in script.js.
   With nothing sending pushes yet, these listeners simply never fire,
   so adding them now cannot affect current app behavior.
   ========================================================= */

self.addEventListener("push", event => {

    // Payload may be missing entirely, or present but not valid JSON -
    // fall back to safe defaults in both cases rather than throwing.
    let payload = {};
    try {
        payload = event.data ? event.data.json() : {};
    } catch (err) {
        payload = {};
    }

    const title = payload.title || "Rampur Free Tuition";
    const options = {
        body: payload.body || "",
        icon: payload.icon || "./icons/icon-192.png",
        badge: payload.badge || "./icons/badge-96.png",
        data: payload.data || {}
    };

    event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", event => {

    event.notification.close();

    // Only ever navigate within this app's own scope - never an
    // arbitrary external URL, even if one somehow ended up in the
    // push payload's data.url.
    let targetUrl = "./";
    const dataUrl = event.notification.data && event.notification.data.url;
    if (typeof dataUrl === "string" && dataUrl.startsWith("./")) {
        targetUrl = dataUrl;
    }

    event.waitUntil(
        clients.matchAll({ type: "window", includeUncontrolled: true }).then(clientList => {
            for (const client of clientList) {
                if ("focus" in client) {
                    return client.focus();
                }
            }
            if (clients.openWindow) {
                return clients.openWindow(targetUrl);
            }
        })
    );
});
