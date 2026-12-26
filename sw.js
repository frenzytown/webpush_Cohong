const CACHE = "so-lien-lac-shell-v17";
const SHELL = ["/", "/huong-dan-cai-dat", "/app.js", "/styles.css", "/manifest.webmanifest", "/icon192.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key.startsWith("so-lien-lac-") && key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin || url.pathname === "/api") return;
  if (request.mode === "navigate") {
    event.respondWith(fetch(request).catch(() => caches.match(url.pathname).then((page) => page || caches.match("/"))));
    return;
  }
  if (!SHELL.includes(url.pathname)) return;
  event.respondWith(
    fetch(request).then((response) => {
      if (response.ok) caches.open(CACHE).then((cache) => cache.put(request, response.clone()));
      return response;
    }).catch(() => caches.match(request)),
  );
});

self.addEventListener("push", (event) => {
  const body = event.data ? event.data.text() : "Có thông báo mới từ giáo viên.";
  event.waitUntil(self.registration.showNotification("Sổ Liên Lạc", { body, icon: "/icon192.png" }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      const client = clients.find((entry) => {
        const url = new URL(entry.url);
        return url.origin === self.location.origin && url.pathname === "/";
      });
      return client ? client.focus() : self.clients.openWindow("/");
    }),
  );
});
