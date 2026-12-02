// Service worker: keep the app shell and the memories you have already read
// available when the network is slow or gone.
//
// Strategy (deliberately conservative):
//   - hashed build assets  → cache-first (they are immutable by construction)
//   - navigations / HTML   → network-first, cached shell as fallback
//   - read-only API GETs   → network-first, cached JSON as fallback, tagged with
//                            X-Nmem-View-Cache: hit so the UI can tell
//   - everything else      → passthrough (auth, SSE, mutations are never cached)
//
// The cache version comes from the build so a deploy invalidates the old shell.

const CACHE = new URL(self.location.href).searchParams.get('v') || 'v1';
const ASSET_CACHE = `nmem-view-assets-${CACHE}`;
const DATA_CACHE = `nmem-view-data-${CACHE}`;
const SHELL_CACHE = `nmem-view-shell-${CACHE}`;

const CACHEABLE_API = /\/api\/(memories|spaces|tags|auth\/status)(\/|\?|$)/;
const NEVER_CACHE = /\/api\/(auth|events|admin)\b|\/api\/memories\/[^/]+\/live-relations(?:\/|$)/;

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      // best effort: the shell is also cached on first navigation
      await cache.addAll(['./', './index.html']).catch(() => {});
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith('nmem-view-') && !key.endsWith(CACHE))
          .map((key) => caches.delete(key)),
      );
      await self.clients.claim();
    })(),
  );
});

const withCacheTag = async (response) => {
  const body = await response.blob();
  const headers = new Headers(response.headers);
  headers.set('X-Nmem-View-Cache', 'hit');
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
};

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (NEVER_CACHE.test(url.pathname)) return;

  // hashed assets: cache-first
  if (/\/assets\/[^/]+\.(js|css|woff2?|svg|png|jpg)$/.test(url.pathname)) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(ASSET_CACHE);
        const hit = await cache.match(request);
        if (hit) return hit;
        const response = await fetch(request);
        if (response.ok) cache.put(request, response.clone());
        return response;
      })(),
    );
    return;
  }

  // read-only API: network-first with cached fallback
  if (CACHEABLE_API.test(url.pathname)) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(DATA_CACHE);
        try {
          const response = await fetch(request);
          if (response.ok) cache.put(request, response.clone());
          return response;
        } catch (error) {
          const hit = await cache.match(request);
          if (hit) return withCacheTag(hit);
          throw error;
        }
      })(),
    );
    return;
  }

  // navigations: network-first, shell fallback
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        const cache = await caches.open(SHELL_CACHE);
        try {
          const response = await fetch(request);
          if (response.ok) cache.put(request, response.clone());
          return response;
        } catch (error) {
          const hit = (await cache.match(request)) || (await cache.match('./')) || (await cache.match('./index.html'));
          if (hit) return hit;
          throw error;
        }
      })(),
    );
  }
});
