// 오프라인·약한 신호에서도 앱이 열리도록 파일을 저장해 둔다.
// - vendor/ (버전 고정 라이브러리): 저장본 우선
// - 나머지 앱 파일: 인터넷 우선이지만 3초 안에 안 오면 저장본
const CACHE = 'jomungaek-v20';
const SHELL = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './sync.js',
  './icon.svg',
  './manifest.webmanifest',
  './vendor/nostr.bundle.js',
  './vendor/qrcode.js',
];
const NET_TIMEOUT = 3000;

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE)
    .then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' }))))
    .catch(() => {}));
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

async function fromNetwork(req) {
  // HTTP 캐시를 건너뛰어 배포 직후 app.js / sync.js 버전이 섞이지 않게 한다.
  const res = await fetch(req, { cache: 'no-cache' });
  if (res && res.ok && res.type === 'basic') {
    const copy = res.clone();
    caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
  }
  return res;
}

async function cached(req) {
  const hit = await caches.match(req, { ignoreSearch: true });
  if (hit) return hit;
  if (req.mode === 'navigate') return caches.match('./index.html');
  return undefined;
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (url.pathname.includes('/vendor/')) {
    e.respondWith((async () => (await caches.match(req)) || fromNetwork(req))());
    return;
  }

  e.respondWith((async () => {
    const net = fromNetwork(req);
    const timeout = new Promise((resolve) => setTimeout(resolve, NET_TIMEOUT, 'timeout'));
    try {
      const first = await Promise.race([net, timeout]);
      if (first !== 'timeout') return first;
      const hit = await cached(req);
      if (hit) return hit;
      return await net; // 저장본도 없으면 계속 기다린다
    } catch {
      const hit = await cached(req);
      if (hit) return hit;
      throw new Error('offline');
    }
  })());
});
