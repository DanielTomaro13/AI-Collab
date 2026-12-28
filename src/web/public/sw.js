/* AI-Collab Service Worker — Static Shell Only (NEVER caches /api/* or SSE) */
const SHELL_CACHE = 'ai-collab-shell-v4';
const NAV_DB_NAME = 'ai-collab-nav';
const NAV_STORE = 'nav';

const PRECACHE_URLS = [
  '/',
  '/index.html',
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

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // NEVER cache or intercept /api/* or SSE streams
  if (url.pathname.startsWith('/api/')) return;
  const accept = req.headers.get('accept') || '';
  if (accept.includes('text/event-stream')) return;

  // SPA navigation requests: network-first with HTTP cache bypass, fallback to cached shell
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req, { cache: 'no-store' })
        .then((res) => {
          if (res.ok && res.type === 'basic') {
            const copy = res.clone();
            caches.open(SHELL_CACHE).then((c) => c.put('/index.html', copy)).catch(() => {});
          }
          return res;
        })
        .catch(async () => {
          const cached = (await caches.match('/index.html')) || (await caches.match('/'));
          return cached || new Response('Offline', { status: 503, statusText: 'Offline' });
        })
    );
    return;
  }

  // Fresh HTML fetches used by the in-app update checker
  if (url.pathname === '/' || url.pathname === '/index.html') {
    event.respondWith(
      fetch(req, { cache: 'no-store' })
        .then((res) => {
          if (res.ok && res.type === 'basic') {
            const copy = res.clone();
            caches.open(SHELL_CACHE).then((c) => c.put('/index.html', copy)).catch(() => {});
          }
          return res;
        })
        .catch(async () => {
          const cached = (await caches.match('/index.html')) || (await caches.match('/'));
          return cached || new Response('Offline', { status: 503, statusText: 'Offline' });
        })
    );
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

      const networkFetch = fetch(req)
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

      // Hashed Vite assets are immutable; cache-first is safe when index.html is fresh. The icons and
      // the manifest keep their names when they change, so they come from the network first.
      return (url.pathname.startsWith('/assets/') && usableCached) || networkFetch;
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
