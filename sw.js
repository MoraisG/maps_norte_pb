/**
 * Service Worker — casca do app com "cache primeiro, atualiza depois".
 *
 * - index.html (navegação): rede primeiro, com limite de espera; se a rede demorar ou faltar, usa o cache.
 *   É o index.html que aponta para os arquivos ?v=N, então um F5 com rede sempre traz a versão publicada.
 * - Demais arquivos do próprio site (JS, CSS, vendor, geojson, ícones): responde do cache na hora e
 *   revalida em segundo plano. Publicar versão nova = subir o ?v= (index.html, VERSAO abaixo e js/app.js).
 * - API (Google Apps Script) e login Google não passam por aqui.
 * - Ladrilhos de mapa (outras origens) seguem direto para a rede. O antigo pacote offline de
 *   satélite foi removido (spec 07 / Q9): no campo sem sinal valem as estradas e casas em vetor.
 */
const VERSAO = 34;
const PREFIXO_CACHE = "territorios-pwa-shell-";
const PREFIXO_PACOTE_ANTIGO = "territorios-tiles-";   // caches do pacote de satélite removido: apagados na ativação
const CACHE_NAME = `${PREFIXO_CACHE}v${VERSAO}`;
const ESPERA_NAVEGACAO_MS = 3000;
const STATIC_ASSETS = [
  "./",
  "./index.html",
  "./manifest.json",
  `./css/tailwind.css?v=${VERSAO}`,
  `./css/styles.css?v=${VERSAO}`,
  "./vendor/leaflet-1.9.4/leaflet.css",
  "./vendor/leaflet-1.9.4/leaflet.js",
  "./vendor/leaflet-1.9.4/images/layers.png",
  "./vendor/leaflet-1.9.4/images/layers-2x.png",
  "./vendor/qrcode-generator-1.4.4/qrcode.js",
  `./js/geo.js?v=${VERSAO}`,
  `./quadras.geojson?v=${VERSAO}`,
  `./vias.geojson?v=${VERSAO}`,
  `./js/frame-guard.js?v=${VERSAO}`,
  `./js/utils.js?v=${VERSAO}`,
  `./js/api.js?v=${VERSAO}`,
  `./js/armazenamento.js?v=${VERSAO}`,
  `./js/fila.js?v=${VERSAO}`,
  `./js/modal-predios.js?v=${VERSAO}`,
  `./js/map.js?v=${VERSAO}`,
  `./js/instalacao.js?v=${VERSAO}`,
  `./js/app.js?v=${VERSAO}`,
  "./assets/icon.svg",
  "./assets/icon-192.png",
  "./assets/icon-512.png",
  "./assets/apple-touch-icon.png",
  "./assets/fonts/inter-latin-var.woff2"
];

/**
 * Instalação atômica (spec 09 / L9): se QUALQUER arquivo da casca falhar (sem rede, sinal fraco,
 * resposta de erro), a instalação inteira é rejeitada. O service worker anterior continua no
 * controle com o cache completo dele, e o navegador tenta instalar de novo na próxima abertura.
 * O cache desta versão, incompleto, é apagado para não sobrar pela metade.
 */
self.addEventListener("install", event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async cache => {
      const falhas = [];
      for (const assetUrl of STATIC_ASSETS) {
        try {
          const response = await fetch(new Request(assetUrl, { cache: "reload" }));
          if (!response || !response.ok) throw new Error(`HTTP ${response ? response.status : "?"}`);
          await cache.put(assetUrl, response);
        } catch (e) {
          falhas.push(assetUrl);
        }
      }
      if (falhas.length) {
        await caches.delete(CACHE_NAME);
        throw new Error(`Instalação incompleta (${falhas.length} arquivo(s) sem download): ${falhas.join(", ")}`);
      }
      // Só toma o lugar da versão anterior depois de guardar a casca inteira
      return self.skipWaiting();
    })
  );
});

self.addEventListener("activate", event => {
  // Remove as cascas antigas e o que sobrou do pacote de satélite removido
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => (k.startsWith(PREFIXO_CACHE) && k !== CACHE_NAME) || k.startsWith(PREFIXO_PACOTE_ANTIGO)).map(k => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

function guardarNoCache(request, response) {
  if (!response || response.status !== 200) return Promise.resolve();
  const copia = response.clone();
  return caches.open(CACHE_NAME).then(cache => cache.put(request, copia)).catch(() => {});
}

/** Navegação: rede primeiro; passado o limite de espera (ou sem rede), responde com a cópia em cache. */
function responderNavegacao(event) {
  const request = event.request;
  const emCache = () => caches.match(request).then(r => r || caches.match("./index.html"));

  const daRede = fetch(request, { cache: "no-store" });
  // Registrado já aqui: se a resposta da rede chegar depois do limite, a cópia em cache ainda é atualizada
  event.waitUntil(daRede.then(response => guardarNoCache(request, response)).catch(() => {}));

  const limite = new Promise(resolve => setTimeout(resolve, ESPERA_NAVEGACAO_MS)).then(emCache);

  return Promise.race([
    daRede.catch(() => undefined),
    limite
  ]).then(resposta => {
    if (resposta) return resposta;
    // Limite vencido sem cópia em cache (ou rede falhou primeiro): fica com o que chegar
    return daRede.catch(() => emCache()).then(r => r || Response.error());
  });
}

/** Arquivos do site: cache primeiro; a rede atualiza a cópia para a próxima abertura. */
function responderArquivo(event) {
  const request = event.request;
  const daRede = fetch(request, { cache: "no-cache" });
  event.waitUntil(daRede.then(response => guardarNoCache(request, response)).catch(() => {}));

  return caches.match(request).then(emCache => emCache || daRede);
}

self.addEventListener("fetch", event => {
  const url = new URL(event.request.url);

  // Nunca intercepta requisições à API do Google Apps Script ou Google Identity
  if (
    event.request.method !== "GET" ||
    url.hostname.includes("script.google.com") ||
    url.hostname.includes("googleusercontent.com") ||
    url.hostname.includes("googleapis.com") ||
    url.hostname.includes("accounts.google.com")
  ) {
    return;
  }

  // Outras origens (ladrilhos OSM/Esri): seguem direto para a rede, com o cache HTTP
  // normal do navegador
  if (url.origin !== self.location.origin) return;

  const ehNavegacao = event.request.mode === "navigate" ||
    url.pathname.endsWith("/") || url.pathname.endsWith("/index.html");

  event.respondWith(ehNavegacao ? responderNavegacao(event) : responderArquivo(event));
});
