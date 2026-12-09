/* 퀀트투자 PWA 서비스워커 — 앱 셸 캐시 + 데이터 오프라인 폴백 */
const VERSION = 'quant-v20';
const SHELL_CACHE = `${VERSION}-shell`;
const DATA_CACHE = `${VERSION}-data`;
const SHELL = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
  './icons/favicon-32.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => !k.startsWith(VERSION)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // 데이터: 네트워크 우선, 실패 시 캐시
  if (url.pathname.endsWith('/data/quant_data.json') || url.pathname.endsWith('quant_data.json')) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(DATA_CACHE).then((c) => c.put(req, copy)).catch(() => {});
          return res;
        })
        .catch(() => caches.match(req).then((hit) => hit || caches.match('./data/quant_data.json')))
    );
    return;
  }

  // 내비게이션: 네트워크 우선, 오프라인이면 캐시된 index
  // GitHub Pages가 HTML에 max-age=600을 주므로, HTTP 캐시를 건너뛰고 새 index를 받아
  // ?v= 쿼리가 붙은 최신 CSS/JS로 즉시 이어지게 한다.
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req, { cache: 'no-store' })
        .catch(() => caches.match('./index.html').then((hit) => hit || caches.match('./')))
    );
    return;
  }

  // 앱 셸: 네트워크 우선, 실패(오프라인) 시에만 캐시 폴백 → 수정 배포가 즉시 반영됨
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(SHELL_CACHE).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() =>
        caches.match(req).then((hit) =>
          hit ||
          caches.match(new URL(req.url).pathname) ||
          caches.match('./index.html')
        )
      )
  );
});
