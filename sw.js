// hardchats service worker — web push receiver. scope: /
// (registered from app.js as /sw.js).
// push: shows the notification, and records the receipt in indexeddb so
// the in-page push status line can say when the last push actually
// arrived on this device. notificationclick: focuses the open hardchats
// tab and tells it to switch to the channel the notification came from,
// or opens one at the deep-link url. it never opens a second tab just
// because one is already open on another channel.
'use strict';

const DB_NAME = 'hardchats';
const STORE = 'pushlog';

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) {
        req.result.createObjectStore(STORE, { keyPath: 'ts' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function recordReceipt(entry) {
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(entry);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    // keep only the last 20 receipts.
    const all = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).getAllKeys();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
    if (all.length > 20) {
      const db2 = await openDb();
      await new Promise((resolve, reject) => {
        const tx = db2.transaction(STORE, 'readwrite');
        const store = tx.objectStore(STORE);
        for (const key of all.slice(0, all.length - 20)) store.delete(key);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    }
  } catch { /* receipt logging is best-effort; the notification matters */ }
}

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : '' };
  }
  const title = data.title || 'hardchats';
  const body = data.body || 'new message';
  const url = data.url || '/';
  const channel = data.channel || null;
  event.waitUntil(Promise.all([
    recordReceipt({ ts: Date.now(), title, body }),
    self.registration.showNotification(title, {
      body,
      // one tag per message id, so notifications stack instead of
      // collapsing onto each other.
      tag: data.id || undefined,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      data: { url, channel },
    }),
  ]));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const url = data.url || '/';
  const channel = data.channel || null;
  event.waitUntil((async () => {
    const all = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) {
      try {
        if (new URL(c.url).pathname.startsWith('/')) {
          // reuse this tab, don't open another one. tell the live page
          // to switch channels; the page handles the not-logged-in case
          // by remembering the channel and applying it after login.
          // navigate as a backstop so a page that missed the message
          // still lands on the right channel (its url carries ?channel=).
          if (channel) {
            try { c.postMessage({ type: 'hardchats:open-channel', channel, url }); } catch { /* fall through to navigate */ }
            try {
              if (new URL(c.url).searchParams.get('channel') !== channel) await c.navigate(url);
            } catch { /* navigate is best-effort; the message already went out */ }
          }
          await c.focus();
          return;
        }
      } catch { /* ignore a client with an unparseable url */ }
    }
    await clients.openWindow(url);
  })());
});
