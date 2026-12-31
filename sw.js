// Só recebe os avisos de contas a vencer. Não guarda páginas: o app continua vindo sempre da internet.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("push", e => {
  let d = {};
  try { d = e.data.json(); } catch {}
  e.waitUntil(self.registration.showNotification(d.titulo || "FinControl", { body: d.texto || "Você tem contas para conferir.", icon: "icon-192.png", tag: d.tag || "contas", data: { url: "./?aba=pagar" } }));
});
self.addEventListener("notificationclick", e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(l => {
    const c = l[0];
    if (c) { c.postMessage("abrir-a-pagar"); return c.focus(); }
    return self.clients.openWindow(e.notification.data?.url || "./");
  }));
});
