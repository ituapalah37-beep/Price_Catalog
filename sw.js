/* sw.js - static shell cache only.
 * - Scope is the folder sw.js lives in, so it works under /Price_Catalog/ on
 *   GitHub Pages. All URLs are resolved against self.registration.scope.
 * - Network first, revalidating (cache: "no-cache") so GitHub Pages' 10 min
 *   HTTP cache can never trap users on a stale build. Cache = offline fallback.
 * - Never touches: non-GET requests, other cross-origin requests (Supabase
 *   auth/REST/storage/realtime), or anything carrying Authorization/apikey.
 * - Bump CACHE_VERSION after deploying changes to shell files (old caches are
 *   deleted on activate). Keep SUPABASE_LIB equal to the <script src> in
 *   index.html. */
"use strict";

var CACHE_VERSION = "pc-shell-v2";
var SUPABASE_LIB = "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.js";
var SHELL = [
  "./",
  "index.html",
  "styles.css",
  "config.js",
  "i18n.js",
  "app.js",
  "manifest.webmanifest",
  "icons/icon.svg",
  "icons/icon-180.png",
  "icons/icon-192.png",
  "icons/icon-512.png",
  "icons/icon-maskable-512.png"
];

function scopeUrl(path) { return new URL(path, self.registration.scope).href; }

self.addEventListener("install", function (event) {
  event.waitUntil(
    caches.open(CACHE_VERSION).then(function (cache) {
      var jobs = SHELL.map(function (url) {
        return cache.add(new Request(url, { cache: "reload" })).catch(function () { /* skip missing */ });
      });
      /* Library copy so the app can cold-start offline. CORS request so we can
       * verify res.ok before caching. */
      jobs.push(
        fetch(new Request(SUPABASE_LIB, { mode: "cors", credentials: "omit", cache: "reload" }))
          .then(function (res) { if (res && res.ok) return cache.put(SUPABASE_LIB, res); })
          .catch(function () {})
      );
      return Promise.all(jobs);
    }).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener("activate", function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (k) { return k !== CACHE_VERSION; })
        .map(function (k) { return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});

function isShellRequest(req) {
  if (req.method !== "GET") return false;
  if (req.headers.has("Authorization") || req.headers.has("apikey")) return false;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return false;
  if (req.mode === "navigate") return true;          /* ?utm=... etc. still served */
  if (url.search) return false;
  var base = new URL(self.registration.scope);
  return SHELL.some(function (p) { return new URL(p, base).pathname === url.pathname; });
}

function offlineNavigation() {
  return caches.match(scopeUrl("index.html"))
    .then(function (r) { return r || caches.match(scopeUrl("./")); })
    .then(function (r) { return r || new Response("Offline", { status: 503, headers: { "Content-Type": "text/plain" } }); });
}

self.addEventListener("fetch", function (event) {
  var req = event.request;

  /* Supabase library from the CDN: network first, cached copy offline. */
  if (req.method === "GET" && req.url === SUPABASE_LIB) {
    event.respondWith(
      fetch(new Request(SUPABASE_LIB, { mode: "cors", credentials: "omit" })).then(function (res) {
        if (res && res.ok) {
          var copy = res.clone();
          caches.open(CACHE_VERSION).then(function (c) { return c.put(SUPABASE_LIB, copy); }).catch(function () {});
        }
        return res;
      }).catch(function () {
        return caches.match(SUPABASE_LIB).then(function (r) { return r || Response.error(); });
      })
    );
    return;
  }

  if (!isShellRequest(req)) return;

  event.respondWith(
    fetch(req, { cache: "no-cache" }).then(function (res) {
      if (res && res.ok && res.type === "basic") {
        var copy = res.clone();
        var key = req.mode === "navigate" ? scopeUrl("index.html") : req;
        caches.open(CACHE_VERSION).then(function (c) { return c.put(key, copy); }).catch(function () {});
      }
      return res;
    }).catch(function () {
      if (req.mode === "navigate") return offlineNavigation();
      return caches.match(req, { ignoreSearch: true }).then(function (r) { return r || Response.error(); });
    })
  );
});
