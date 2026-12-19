/* Service Worker: zeigt Push-Nachrichten an und öffnet beim Tippen den richtigen Chat. */

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (e) {
    data = { body: event.data ? event.data.text() : '' };
  }

  event.waitUntil((async () => {
    // Wer den Chat gerade vor sich hat, braucht keine Benachrichtigung.
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const watching = windows.some((c) => {
      const hash = decodeURIComponent((c.url.split('#')[1] || ''));
      return c.visibilityState === 'visible' && data.channel && hash === data.channel;
    });
    if (watching) return;

    await self.registration.showNotification(data.title || 'Neue Nachricht', {
      body: data.body || '',
      icon: '/static/icons/icon-192.png',
      tag: data.channel || 'chat',   // neue Nachrichten im selben Chat ersetzen die alte Anzeige
      renotify: true,
      data: { url: data.url || '/' },
    });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL((event.notification.data && event.notification.data.url) || '/', self.location.origin);

  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of windows) {
      if (new URL(c.url).pathname === target.pathname) {
        await c.focus();
        if ('navigate' in c) { try { await c.navigate(target.href); } catch (e) { /* ignore */ } }
        return;
      }
    }
    await self.clients.openWindow(target.href);
  })());
});
