const VERSION = "BUILD_VERSION";
const CACHE_NAME = "jessica-dashboard-vCACHE_VERSION";
const APP_SHELL = SHELL_PATHS;
const INTEGRITY = SHELL_HASHES;
const scope = new URL("./", self.location.href);
const assetUrl = path => {
  const url = new URL("builds/"+VERSION+"/"+(path==="./"?"index.html":path.slice(2)), scope);
  if (!["./","./index.html"].includes(path)) url.searchParams.set("build",VERSION);
  return url;
};

self.addEventListener("install", event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll(APP_SHELL.slice(1).map(path => new Request(assetUrl(path), {
      cache:"reload", integrity:INTEGRITY[path]
    })));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", event => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return;
  const relative = url.pathname.slice(scope.pathname.length);
  const match = relative.match(/^builds\/(\d{4}\.\d{2}\.\d{2}\.\d+)\/(.+)$/);
  if (!match && relative !== "" && relative !== "index.html" && relative !== "manifest.webmanifest") return;
  const path = "./"+(match ? match[2] : relative);
  if (!APP_SHELL.includes(path)) return;
  const build = match?.[1];
  if (build && build !== VERSION) {
    if (!/^\d{4}\.\d{2}\.\d{2}\.\d+$/.test(build)) return;
    event.respondWith(caches.match(request,{cacheName:"jessica-dashboard-v"+build.replaceAll(".","-")})
      .then(response => response || new Response("",{status:504})));
    return;
  }
  if (match && url.href !== assetUrl(path).href) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const saved = await cache.match(assetUrl(path));
    if (saved) return saved;
    try {
      return await fetch(new Request(assetUrl(path),{cache:"reload",integrity:INTEGRITY[path]}));
    } catch {
      return new Response("",{status:504});
    }
  })());
});
