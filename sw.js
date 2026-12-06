// Service worker: shows push notifications even when the app/browser is closed
const CACHE = 'wc-shell-v4';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(
  caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())
));
// Speed + resilience: app shell falls back to cache on slow/offline networks; icons and fonts load instantly. API is never cached.
self.addEventListener('fetch', e => {
  const r = e.request; if (r.method !== 'GET') return;
  const u = new URL(r.url);
  if (u.origin === location.origin && (u.pathname.startsWith('/api') || u.pathname.startsWith('/admin') || u.pathname === '/sw.js')) return;
  if (r.mode === 'navigate' && u.origin === location.origin) {
    e.respondWith(
      Promise.race([fetch(r), new Promise((_, no) => setTimeout(no, 5000))])
        .then(res => { if (res.ok) { const c = res.clone(); caches.open(CACHE).then(x => x.put(u.pathname === '/' ? '/' : '/app', c)); } return res; })
        .catch(() => caches.match(u.pathname === '/' ? '/' : '/app').then(h => h || fetch(r)))
    );
    return;
  }
  const static_ = (u.origin === location.origin && /\.(png|jpg|jpeg|webp|svg|woff2?)$/.test(u.pathname)) || u.hostname === 'fonts.gstatic.com' || u.hostname === 'fonts.googleapis.com';
  if (static_) {
    e.respondWith(caches.open(CACHE).then(async c => {
      const hit = await c.match(r);
      const net = fetch(r).then(res => { if (res.ok || res.type === 'opaque') c.put(r, res.clone()); return res; }).catch(() => hit);
      return hit || net;
    }));
  }
});
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data.json(); } catch { d = { title: 'Notification', body: e.data ? e.data.text() : '' }; }
  const opts = { body: d.body || '', data: { url: d.url || '/app' }, tag: d.tag || undefined, icon: d.icon || '/icon-192.png', badge: d.icon || '/icon-192.png', vibrate: [120, 60, 120] };
  if (opts.tag) opts.renotify = true;
  if (d.image) opts.image = d.image;
  e.waitUntil(self.registration.showNotification(d.title || 'Notification', opts));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/app';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const c of list) if ('focus' in c) return c.focus();
    return self.clients.openWindow(url);
  }));
});
