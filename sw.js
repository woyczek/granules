const C = 'granules-1.9.14';
const FILES = ['./', './index.html', './manifest.json', './icon-180.png', './icon-512.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(C).then(c => c.addAll(FILES))); self.skipWaiting(); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== C).map(k => caches.delete(k)))));
  self.clients.claim();
});
// Réseau d'abord (mises à jour automatiques), cache si pas de réseau.
// La météo reste un module séparé; on l'injecte dans l'application monopage pour conserver son HTML autonome.
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (u.origin !== location.origin || e.request.method !== 'GET') return;
  e.respondWith((async () => {
    let response;
    try {
      response = await Promise.race([
        fetch(e.request).then(r => { const cp = r.clone(); caches.open(C).then(c => c.put(e.request, cp)); return r; }),
        new Promise((_, rej) => setTimeout(rej, 4000))
      ]);
    } catch (_) {
      response = await caches.match(e.request, {ignoreSearch:true}) || await caches.match('./index.html');
    }
    if (response && e.request.mode === 'navigate' && /text\/html/i.test(response.headers.get('content-type') || '')) {
      const html = await response.text();
      const tag = '<script src="./weather.js?v=1.9.14"></script>';
      if (!html.includes(tag)) {
        const headers = new Headers(response.headers);
        headers.delete('content-length');
        return new Response(html.replace(/<\/body>/i, `${tag}</body>`), {status:response.status, statusText:response.statusText, headers});
      }
      return new Response(html, {status:response.status, statusText:response.statusText, headers:response.headers});
    }
    return response;
  })());
});
