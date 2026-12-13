'use strict';
const CACHE='samarina-companion-shell-v12';
const SCANNER_CACHE='samarina-companion-scanner-v1';
const SHELL=['/mobile/','/mobile/index.html','/mobile/login.html','/mobile/mobile.css','/mobile/login.css','/mobile/app.js','/mobile/login.js','/mobile/manifest.webmanifest','/mobile/icon.svg'];
const SCANNER='https://unpkg.com/@zxing/browser@0.1.5';
self.addEventListener('install',event=>{
 event.waitUntil((async()=>{
  const cache=await caches.open(CACHE);
  await Promise.all(SHELL.map(async path=>{try{const response=await fetch(path,{cache:'reload'});if(response.ok)await cache.put(path,response.clone());}catch(_){}}));
  try{const response=await fetch(SCANNER,{mode:'cors',cache:'reload'});if(response.ok)(await caches.open(SCANNER_CACHE)).put(SCANNER,response.clone());}catch(_){}
  await self.skipWaiting();
 })());
});
self.addEventListener('activate',event=>{
 event.waitUntil((async()=>{const keys=await caches.keys();await Promise.all(keys.filter(k=>k.startsWith('samarina-companion-')&&k!==CACHE&&k!==SCANNER_CACHE).map(k=>caches.delete(k)));await self.clients.claim();})());
});
self.addEventListener('fetch',event=>{
 const request=event.request;if(request.method!=='GET')return;
 const url=new URL(request.url);
 if(url.href===SCANNER){event.respondWith((async()=>{const cache=await caches.open(SCANNER_CACHE);const cached=await cache.match(SCANNER);if(cached)return cached;try{const response=await fetch(request);if(response.ok)cache.put(SCANNER,response.clone());return response;}catch(_){return new Response('Barcode scanner library unavailable offline.',{status:503,headers:{'Content-Type':'text/plain'}});}})());return;}
 if(url.origin!==self.location.origin)return;
 if(request.mode==='navigate'&&url.pathname==='/mobile/'){event.respondWith(fetch(request).then(response=>{const copy=response.clone();caches.open(CACHE).then(c=>c.put('/mobile/',copy));return response;}).catch(()=>caches.match('/mobile/')));return;}
 if(url.pathname.startsWith('/mobile/'))event.respondWith(caches.match(request).then(cached=>cached||fetch(request).then(response=>{if(response.ok)caches.open(CACHE).then(c=>c.put(request,response.clone()));return response;})));
});
