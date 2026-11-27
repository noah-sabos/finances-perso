/*
 * Finances Perso — service worker écrit à la main (aucun plugin, aucune dépendance).
 *
 * Rôle : faire fonctionner l'application HORS CONNEXION, sans jamais contacter un tiers.
 *  - Précache de l'application compilée (dist/) : le worker lit index.html, en déduit les fichiers référencés
 *    (scripts, feuilles de style, puis fichiers cités par ceux-ci), les télécharge ET les range dans un cache
 *    nommé « fp-static-<version> ». La version est l'empreinte SHA-256 de tout le contenu précaché : elle change
 *    dès qu'un octet de l'application change. Aucune liste n'est écrite à la main ni générée au build.
 *  - Stratégie cache d'abord : toute requête GET de MÊME ORIGINE est servie depuis le cache ; les navigations
 *    reçoivent index.html. Une requête d'une autre origine n'est jamais interceptée (et la CSP la bloque).
 *  - Mise à jour propre : la page demande une vérification (message CHECK_UPDATE) au lancement et au retour au
 *    premier plan. Si le contenu a changé, la nouvelle version est téléchargée à côté (« en attente ») ; l'ancienne
 *    reste servie jusqu'à ce que l'utilisateur accepte (message APPLY_UPDATE) : la version active bascule, les
 *    anciens caches sont supprimés, la page se recharge. Aucun skipWaiting automatique.
 *  - Les données (IndexedDB) ne sont jamais touchées par le worker.
 * Chemins relatifs à l'emplacement de ce fichier : fonctionne sous n'importe quel sous-chemin (base './').
 * Le seul usage du réseau est la lecture des fichiers statiques de cette origine (installation et vérification).
 */
'use strict';

var CACHE_PREFIX = 'fp-static-';
var META_CACHE = 'fp-meta';
var BASE = new URL('./', self.location.href).href;
var CURRENT_KEY = BASE + '__fp-current';
var PENDING_KEY = BASE + '__fp-pending';
var COMPLETE_KEY = BASE + '__fp-complete';
var INDEX_URL = BASE + 'index.html';
/** Indispensables : l'installation échoue (et sera retentée) si l'un manque. */
var REQUIRED = ['index.html', 'app.webmanifest', 'icon.svg', 'icons/apple-touch-icon.png', 'icons/icon-192.png', 'icons/icon-512.png'];
/** Mis en cache s'ils existent (aucun pour l'instant : les icônes PNG sont désormais indispensables). */
var OPTIONAL = [];
/** Références à des fichiers locaux dans index.html, le JS et le CSS : "./x.js", 'assets/x.css', url(x.svg). */
var REF_RE = /["'(]((?:\.{1,2}\/)?[A-Za-z0-9_@~%.\/-]+\.(?:js|mjs|css|svg|png|jpg|jpeg|webp|ico|woff2?|webmanifest|json))(?:\?[^"')]*)?["')]/g;
var TEXT_RE = /\.(?:html|js|mjs|css|svg|webmanifest|json)$/;

// ---------- Fonctions pures (testées sans navigateur) ----------

function cacheNameFor(version) {
  return CACHE_PREFIX + version;
}

/** Caches de l'application à supprimer : tous ceux du préfixe qui ne sont pas dans `keepNames`. */
function obsoleteCaches(names, keepNames) {
  return names.filter(function (n) {
    return n.indexOf(CACHE_PREFIX) === 0 && keepNames.indexOf(n) === -1;
  });
}

/** Adresse de même origine, dans le périmètre du worker, sans paramètres ni ancre ; `null` sinon. */
function normalize(href) {
  var u;
  try {
    u = new URL(href);
  } catch (e) {
    return null;
  }
  if (u.origin !== self.location.origin || u.href.indexOf(BASE) !== 0) return null;
  u.search = '';
  u.hash = '';
  return u.href;
}

/** Fichiers locaux cités par un texte (HTML, JS, CSS), résolus depuis `fromUrl` ET depuis la base (Vite). */
function extractRefs(text, fromUrl) {
  var found = {};
  var out = [];
  var m;
  REF_RE.lastIndex = 0;
  while ((m = REF_RE.exec(text)) !== null) {
    var ref = m[1];
    if (/^(?:https?:)?\/\//.test(ref) || ref.charAt(0) === '/') continue;
    var candidates = [];
    try {
      candidates.push(new URL(ref, fromUrl).href);
      if (ref.charAt(0) !== '.') candidates.push(new URL(ref, BASE).href);
    } catch (e) {
      continue;
    }
    for (var i = 0; i < candidates.length; i++) {
      var n = normalize(candidates[i]);
      if (n !== null && !found[n]) {
        found[n] = true;
        out.push(n);
      }
    }
  }
  return out;
}

function toHex(buf) {
  var bytes = new Uint8Array(buf);
  var s = '';
  for (var i = 0; i < bytes.length; i++) s += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
  return s;
}

/** Version = SHA-256 (16 premiers caractères hexadécimaux) de « adresse + contenu » de chaque fichier, triés par adresse. */
function versionOf(entries) {
  var sorted = entries.slice().sort(function (a, b) {
    return a.url < b.url ? -1 : a.url > b.url ? 1 : 0;
  });
  var enc = new TextEncoder();
  var parts = [];
  var total = 0;
  sorted.forEach(function (e) {
    var head = enc.encode(e.url + '\n' + e.buf.byteLength + '\n');
    parts.push(head, new Uint8Array(e.buf));
    total += head.length + e.buf.byteLength;
  });
  var all = new Uint8Array(total);
  var offset = 0;
  parts.forEach(function (p) {
    all.set(p, offset);
    offset += p.length;
  });
  return crypto.subtle.digest('SHA-256', all).then(function (d) {
    return toHex(d).slice(0, 16);
  });
}

/** Clé de cache d'une requête : la navigation reçoit index.html ; sinon adresse sans paramètres. */
function cacheKeyFor(request) {
  var u = new URL(request.url);
  if (request.mode === 'navigate') return INDEX_URL;
  return u.origin + u.pathname;
}

// ---------- Cache et pointeurs de version ----------

function readPtr(key) {
  return caches.open(META_CACHE).then(function (c) {
    return c.match(key);
  }).then(function (r) {
    return r ? r.text() : null;
  });
}

function writePtr(key, value) {
  return caches.open(META_CACHE).then(function (c) {
    return value === null ? c.delete(key) : c.put(key, new Response(value));
  });
}

function isComplete(version) {
  return caches.has(cacheNameFor(version)).then(function (has) {
    if (!has) return false;
    return caches.open(cacheNameFor(version)).then(function (c) {
      return c.match(COMPLETE_KEY);
    }).then(function (r) {
      return !!r;
    });
  });
}

/** Version active si son cache existe encore (le système peut l'évincer) ; sinon `null`. */
function currentVersion() {
  return readPtr(CURRENT_KEY).then(function (v) {
    if (!v) return null;
    return isComplete(v).then(function (ok) {
      return ok ? v : null;
    });
  });
}

/** Supprime tous les caches de l'application autres que la version active et la version en attente. */
function cleanup() {
  return Promise.all([readPtr(CURRENT_KEY), readPtr(PENDING_KEY), caches.keys()]).then(function (r) {
    var keep = [r[0], r[1]].filter(Boolean).map(cacheNameFor);
    return Promise.all(obsoleteCaches(r[2], keep).map(function (n) {
      return caches.delete(n);
    }));
  });
}

// ---------- Téléchargement de l'application ----------

/** Télécharge index.html et tout ce qui en découle ; renvoie { version, entries }. Échoue si un fichier indispensable manque. */
function collect() {
  var seen = {};
  var queue = [];
  var entries = [];
  function push(url, required) {
    if (seen[url]) return;
    seen[url] = true;
    queue.push({ url: url, required: required });
  }
  REQUIRED.forEach(function (p) {
    push(BASE + p, true);
  });
  OPTIONAL.forEach(function (p) {
    push(BASE + p, false);
  });
  function step() {
    var item = queue.shift();
    if (!item) return Promise.resolve();
    return self.fetch(new Request(item.url, { cache: 'reload' })).then(function (res) {
      var type = res.headers.get('content-type') || '';
      // Page de repli de l'hébergeur (HTML renvoyé pour un fichier inconnu) : ignorée sauf pour index.html.
      if (!res.ok || (/text\/html/.test(type) && item.url !== INDEX_URL)) {
        if (item.required) throw new Error('fichier indispensable absent : ' + item.url);
        return undefined;
      }
      return res.arrayBuffer().then(function (buf) {
        entries.push({ url: item.url, buf: buf, type: type });
        if (TEXT_RE.test(item.url)) {
          var fromIndex = item.url === INDEX_URL;
          extractRefs(new TextDecoder().decode(buf), item.url).forEach(function (u) {
            push(u, fromIndex && /\.(?:js|css)$/.test(u));
          });
        }
      });
    }, function (e) {
      if (item.required) throw e;
      return undefined;
    }).then(step);
  }
  return step().then(function () {
    return versionOf(entries).then(function (version) {
      return { version: version, entries: entries };
    });
  });
}

/** Écrit tous les fichiers dans le cache de la version, puis le marqueur « complet » (un cache sans marqueur est ignoré). */
function stage(collected) {
  return caches.open(cacheNameFor(collected.version)).then(function (cache) {
    return Promise.all(collected.entries.map(function (e) {
      return cache.put(e.url, new Response(e.buf, { status: 200, headers: { 'content-type': e.type || 'application/octet-stream' } }));
    })).then(function () {
      return cache.put(COMPLETE_KEY, new Response('1'));
    });
  });
}

function stageIfNeeded(collected) {
  return isComplete(collected.version).then(function (has) {
    return has ? undefined : stage(collected);
  });
}

// ---------- Vérification et application des mises à jour ----------

function status() {
  return Promise.all([currentVersion(), readPtr(PENDING_KEY)]).then(function (r) {
    return { status: r[0] ? 'ready' : 'empty', version: r[0], pending: r[1] };
  });
}

/** Compare la version en ligne et la version active : rien (à jour), « update-ready » (prête), ou « offline ». */
function checkUpdate() {
  return collect().then(function (c) {
    return currentVersion().then(function (cur) {
      if (cur === c.version) {
        return writePtr(PENDING_KEY, null).then(cleanup).then(function () {
          return { status: 'up-to-date', version: cur, pending: null };
        });
      }
      return stageIfNeeded(c).then(function () {
        // Aucune version utilisable (première fois, cache évincé) : elle devient active tout de suite.
        if (!cur) {
          return writePtr(CURRENT_KEY, c.version).then(function () {
            return { status: 'ready', version: c.version, pending: null };
          });
        }
        return writePtr(PENDING_KEY, c.version).then(function () {
          return { status: 'update-ready', version: cur, pending: c.version };
        });
      });
    });
  }).catch(function () {
    return { status: 'offline' };
  });
}

/** Bascule sur la version en attente, supprime les anciens caches. */
function applyUpdate() {
  return readPtr(PENDING_KEY).then(function (p) {
    if (!p) return status();
    return isComplete(p).then(function (ok) {
      if (!ok) return writePtr(PENDING_KEY, null).then(status);
      return writePtr(CURRENT_KEY, p).then(function () {
        return writePtr(PENDING_KEY, null);
      }).then(cleanup).then(function () {
        return { status: 'applied', version: p, pending: null };
      });
    });
  });
}

function broadcast(message) {
  var payload = Object.assign({ type: 'FP_SW' }, message);
  return self.clients.matchAll({ includeUncontrolled: true, type: 'window' }).then(function (list) {
    list.forEach(function (client) {
      client.postMessage(payload);
    });
  });
}

// ---------- Évènements ----------

self.addEventListener('install', function (event) {
  event.waitUntil(collect().then(function (c) {
    return stageIfNeeded(c).then(currentVersion).then(function (cur) {
      if (!cur) return writePtr(CURRENT_KEY, c.version);
      if (cur !== c.version) return writePtr(PENDING_KEY, c.version);
      return undefined;
    });
  }));
});

self.addEventListener('activate', function (event) {
  event.waitUntil(cleanup().then(function () {
    return self.clients.claim();
  }));
});

/** Réseau pour un fichier de cette origine absent du cache ; message clair hors connexion. */
function networkOrOffline(request) {
  return self.fetch(request).catch(function () {
    return new Response('Hors connexion', { status: 503, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  });
}

self.addEventListener('fetch', function (event) {
  var request = event.request;
  if (request.method !== 'GET') return;
  var url = new URL(request.url);
  // Jamais d'interception d'un tiers : seules les requêtes de cette origine, dans le périmètre du worker.
  if (url.origin !== self.location.origin || url.href.indexOf(BASE) !== 0) return;
  event.respondWith(currentVersion().then(function (version) {
    if (!version) return networkOrOffline(request);
    return caches.open(cacheNameFor(version)).then(function (c) {
      return c.match(cacheKeyFor(request));
    }).then(function (hit) {
      return hit || networkOrOffline(request);
    });
  }));
});

self.addEventListener('message', function (event) {
  var data = event.data || {};
  if (data.type === 'CHECK_UPDATE') event.waitUntil(checkUpdate().then(broadcast));
  else if (data.type === 'APPLY_UPDATE') event.waitUntil(applyUpdate().then(broadcast));
  else if (data.type === 'GET_STATUS') event.waitUntil(status().then(broadcast));
  else if (data.type === 'SKIP_WAITING') self.skipWaiting();
});

// Exposition des fonctions pures pour les tests (jamais activée en production).
if (typeof self.__FP_SW_EXPOSE__ !== 'undefined') {
  self.__FP_SW__ = {
    cacheNameFor: cacheNameFor, obsoleteCaches: obsoleteCaches, extractRefs: extractRefs, versionOf: versionOf, cacheKeyFor: cacheKeyFor,
    normalize: normalize, collect: collect, checkUpdate: checkUpdate, applyUpdate: applyUpdate, status: status, BASE: BASE,
  };
}
