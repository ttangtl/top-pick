// 由 tools/build.mjs 生成 web/sw.js，不要直接改 web/sw.js。
// 第一次打开时把整页（含数据和头像）存进手机，之后断网也能秒开；数据更新后缓存名变，自动换新。
const CACHE = 'pick-__VERSION__';
const FILES = __FILES__;

// cache: 'reload'：直接找服务器要，不用浏览器自己的 HTTP 缓存。GitHub Pages 给每个文件 10 分钟缓存，
// 不这样的话，发布前 10 分钟内打开过的手机会把旧的网页、数据装进新版本缓存里（11-26 实测）。
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE)
    .then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  e.respondWith(caches.match(e.request, { ignoreSearch: true }).then((hit) => hit || fetch(e.request).then((res) => {
    // 补全的对位打法（data/ai/）不在清单里，太大；看过哪个对面就存哪个，之后断网也能看
    if (res.ok && new URL(e.request.url).pathname.includes('/data/ai/')) {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(e.request, copy));
    }
    return res;
  })));
});
