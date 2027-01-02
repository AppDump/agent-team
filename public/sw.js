// Tapping a notification opens its chat. Phones drop the page's Notification.onclick, so this lives in a service worker.
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const { projectId, channel } = e.notification.data || {};
  e.waitUntil((async () => {
    const [client] = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    if (client) { await client.focus(); client.postMessage({ open: { projectId, channel } }); return; }
    await self.clients.openWindow(`/?open=${encodeURIComponent(`${projectId}::${channel}`)}`);
  })());
});
