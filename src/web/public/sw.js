/* AI-Collab Service Worker — Static Shell Only (NEVER caches /api/* or SSE) */
const SHELL_CACHE = 'ai-collab-shell-v5';
const NAV_DB_NAME = 'ai-collab-nav';
const NAV_STORE = 'nav';

const PRECACHE_URLS = [
  '/manifest.webmanifest',
  '/icons/icon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/apple-touch-icon-180.png',
];

function openNavDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(NAV_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(NAV_STORE)) {
        db.createObjectStore(NAV_STORE, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function writePendingThreadId(threadId) {
  if (!threadId) return;
  try {
    const db = await openNavDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(NAV_STORE, 'readwrite');
      tx.objectStore(NAV_STORE).put({
        key: 'pendingThreadId',
        pendingThreadId: String(threadId),
        ts: Date.now(),
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Ignore IDB failure in restricted contexts
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .then(() => fetch('/', { cache: 'no-store' }))
      .then(storeShell)
      .catch(() => undefined)
  );
  // Intentionally do NOT call skipWaiting() automatically — deferred update toast triggers SKIP_WAITING
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== SHELL_CACHE)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;

  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }

  if (data.type === 'CLEAR_CACHES') {
    event.waitUntil(
      caches.keys().then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
    );
  }
});

// A sleeping Mac does not refuse the request, so without a limit the screen stays empty.
const NAVIGATION_WAIT_MS = 2500;

async function savedShell() {
  return (await caches.match('/index.html')) || (await caches.match('/'));
}

async function cachedShell() {
  return (await savedShell()) || new Response('Offline', { status: 503, statusText: 'Offline' });
}

// A Mac that sleeps never answers. Safari opens only six connections to one address, so requests
// that wait for ever would keep the app from reaching the Mac once it is awake.
const giveUpAfter = (ms) => AbortSignal.timeout(ms);

async function openShell(fromNetwork) {
  const late = new Promise((resolve) => setTimeout(resolve, NAVIGATION_WAIT_MS));
  try {
    const res = await Promise.race([fromNetwork, late]);
    // Tailscale answers with an error page of its own while the app is not running.
    if (res && res.status < 500) return res;
    return (await savedShell()) || res || (await fromNetwork);
  } catch {
    return cachedShell();
  }
}

// A page is only worth keeping together with the scripts it asks for. Saving a newer page alone
// would leave nothing that can start without the server.
async function storeShell(res) {
  if (!res.ok || res.type !== 'basic') return;
  const cache = await caches.open(SHELL_CACHE);
  const html = await res.clone().text();
  const assets = [...new Set(html.match(/\/assets\/[A-Za-z0-9._-]+/g) || [])];
  const missing = [];
  for (const asset of assets) {
    if (!(await cache.match(asset))) missing.push(asset);
  }
  try {
    await cache.addAll(missing);
    await cache.put('/index.html', res);
  } catch {
    // Keep the saved page and scripts that still fit together
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // NEVER cache or intercept /api/* or SSE streams
  if (url.pathname.startsWith('/api/')) return;
  const accept = req.headers.get('accept') || '';
  if (accept.includes('text/event-stream')) return;

  // The update checker asks for the page itself and must see what the server has now.
  if (req.mode !== 'navigate' && (url.pathname === '/' || url.pathname === '/index.html')) {
    event.respondWith(
      fetch(req, { cache: 'no-store', signal: giveUpAfter(30_000) })
        .then((res) => {
          event.waitUntil(storeShell(res.clone()));
          return res;
        })
        .catch(() => cachedShell())
    );
    return;
  }

  // Opening the app: the server's page when it answers soon, the saved one when it does not.
  if (req.mode === 'navigate') {
    const fromNetwork = fetch(req, { cache: 'no-store', signal: giveUpAfter(30_000) });
    event.waitUntil(
      fromNetwork.then((res) => storeShell(res.clone())).catch(() => undefined)
    );
    event.respondWith(openShell(fromNetwork));
    return;
  }

  // Static shell assets (/assets/*, /icons/*, manifest)
  const isStaticAsset =
    url.pathname.startsWith('/assets/') ||
    url.pathname.startsWith('/icons/') ||
    url.pathname === '/manifest.webmanifest';

  if (!isStaticAsset) return;

  event.respondWith(
    caches.match(req).then((cached) => {
      const cachedType = cached ? (cached.headers.get('content-type') || '').toLowerCase() : '';
      // A previous SPA fallback could cache index.html under a hashed .js URL.
      // Never reuse that HTML as a script/style/asset response.
      const usableCached = cached && !cachedType.startsWith('text/html') ? cached : undefined;
      // Hashed Vite assets never change under the same name, so the saved one needs no request.
      if (usableCached && url.pathname.startsWith('/assets/')) return usableCached;

      // The icons and the manifest keep their names when they change: the network goes first.
      // A script that is not saved yet may take its time on a slow connection.
      return fetch(req, usableCached ? { signal: giveUpAfter(5_000) } : {})
        .then((res) => {
          const contentType = (res.headers.get('content-type') || '').toLowerCase();
          const isHtml = contentType.startsWith('text/html');
          if (res.ok && res.type === 'basic' && !isHtml) {
            const copy = res.clone();
            caches.open(SHELL_CACHE).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => usableCached || new Response('', { status: 504 }));
    })
  );
});

self.addEventListener('push', (event) => {
  let payload = {
    title: 'AI-Collab',
    body: 'Update ready — tap to open',
    threadId: null,
    tag: 'ai-collab-update',
    unreadCount: 1,
  };

  try {
    if (event.data) {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') {
        payload = {
          title: typeof parsed.title === 'string' ? parsed.title : payload.title,
          body: typeof parsed.body === 'string' ? parsed.body : payload.body,
          threadId: typeof parsed.threadId === 'string' ? parsed.threadId : null,
          tag: typeof parsed.tag === 'string' ? parsed.tag : payload.tag,
          unreadCount:
            typeof parsed.unreadCount === 'number' && parsed.unreadCount >= 0
              ? parsed.unreadCount
              : 1,
        };
      }
    }
  } catch {
    // Keep generic lock-screen-safe fallback copy
  }

  const targetUrl = payload.threadId ? `/t/${encodeURIComponent(payload.threadId)}` : '/';

  const work = async () => {
    if (typeof self.navigator !== 'undefined' && typeof self.navigator.setAppBadge === 'function') {
      try {
        if (payload.unreadCount > 0) {
          await self.navigator.setAppBadge(payload.unreadCount);
        } else if (typeof self.navigator.clearAppBadge === 'function') {
          await self.navigator.clearAppBadge();
        }
      } catch {
        // Ignore unsupported badge errors
      }
    }

    await self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      tag: payload.tag,
      renotify: true,
      data: {
        threadId: payload.threadId,
        url: targetUrl,
      },
    });
  };

  event.waitUntil(work());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const threadId = typeof data.threadId === 'string' ? data.threadId : null;
  const targetUrl = typeof data.url === 'string' ? data.url : threadId ? `/t/${encodeURIComponent(threadId)}` : '/';

  const work = async () => {
    // iOS cold-start workaround: persist pendingThreadId in IndexedDB before opening window
    if (threadId) {
      await writePendingThreadId(threadId);
    }

    const windowClients = await self.clients.matchAll({
      type: 'window',
      includeUncontrolled: true,
    });

    for (const client of windowClients) {
      if (client.url.startsWith(self.location.origin)) {
        try {
          if ('focus' in client) await client.focus();
          client.postMessage({ type: 'NAVIGATE_THREAD', threadId, url: targetUrl });
          if ('navigate' in client && threadId) {
            await client.navigate(targetUrl).catch(() => {});
          }
          return;
        } catch {
          // Fallback to openWindow below
        }
      }
    }

    if (self.clients.openWindow) {
      await self.clients.openWindow(targetUrl);
    }
  };

  event.waitUntil(work());
});
