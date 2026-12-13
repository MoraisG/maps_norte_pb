/**
 * Ruas e estradas offline (spec 07, fase 1; spec 09 / Q1): gerador scripts/rurais/gerar-vias-rurais.js
 * (modo --todos), arquivo vias.geojson (só atributos públicos do OSM, todos os territórios, cada
 * trecho uma vez, na casca do service worker) e camadas do mapa do cartão e do mapa geral
 * (js/map.js) com Leaflet simulado.
 */
const fs = require("fs"), vm = require("vm"), path = require("path"), assert = require("assert");
const RAIZ = path.join(__dirname, "..");
const ler = arq => fs.readFileSync(path.join(RAIZ, arq), "utf8");
const Geo = require("../js/geo.js");
const Osm = require("../scripts/lib/overpass.js");
const Vias = require("../scripts/rurais/gerar-vias-rurais.js");

(async () => {
  // -------------------------------------------------------------------------------------------
  // Geometria do gerador
  // -------------------------------------------------------------------------------------------
  const densa = Vias.densificar([[0, 0], [100, 0]], 40);
  assert.deepStrictEqual(densa.map(p => p[0]), [0, 100 / 3, 200 / 3, 100], "densificar: trechos de no máximo 40 m");

  const reta = [[0, 0], [10, 0.5], [20, -0.5], [30, 0], [40, 20]];
  assert.deepStrictEqual(Vias.simplificarLinha(reta, 3), [[0, 0], [30, 0], [40, 20]], "Douglas-Peucker remove desvios < 3 m");
  assert.deepStrictEqual(Vias.simplificarLinha([[0, 0], [1, 1]], 3), [[0, 0], [1, 1]]);

  // Território quadrado de 1 km; linha que o atravessa de oeste a leste, de -2 km a +3 km
  const quadrado = [[[0, 0], [1000, 0], [1000, 1000], [0, 1000]]];
  const trechos = Vias.recortarLinha([[-2000, 500], [3000, 500]], [quadrado], 300, 40);
  assert.strictEqual(trechos.length, 1, "um trecho contínuo");
  const xs = trechos[0].map(p => p[0]);
  assert.ok(Math.min(...xs) >= -300 - 40 - 1e-6 && Math.min(...xs) <= -300 + 1e-6, "começa na margem de 300 m (+ 1 ponto)");
  assert.ok(Math.max(...xs) >= 1300 - 1e-6 && Math.max(...xs) <= 1340 + 1e-6, "termina na margem de 300 m (+ 1 ponto)");
  assert.deepStrictEqual(Vias.recortarLinha([[-2000, 3000], [3000, 3000]], [quadrado], 300, 40), [], "linha distante fica de fora");
  // Linha que sai e volta: dois trechos
  const zigue = Vias.recortarLinha([[500, 500], [500, 3000], [600, 3000], [600, 500]], [quadrado], 300, 40);
  assert.strictEqual(zigue.length, 2, "sai da área e volta: dois trechos");

  // -------------------------------------------------------------------------------------------
  // Atributos: só classe, nome/referência e superfície
  // -------------------------------------------------------------------------------------------
  assert.deepStrictEqual(
    Vias.atributosVia({ highway: "unclassified", name: "Estrada X", surface: "unpaved", operator: "Fulano", access: "private", "addr:housenumber": "12", note: "casa do João" }),
    { h: "unclassified", n: "Estrada X", s: "unpaved" });
  assert.deepStrictEqual(Vias.atributosVia({ highway: "trunk", ref: "BR-158" }), { h: "trunk", n: "BR-158" });
  assert.deepStrictEqual(Vias.atributosVia({ highway: "track" }), { h: "track" });

  const via = (id, tags, pts) => ({ type: "way", id, tags, geometry: pts.map(([lat, lon]) => ({ lat, lon })) });
  assert.ok(Vias.viaAceita(via(1, { highway: "track" }, [[0, 0], [0, 1]])));
  assert.ok(!Vias.viaAceita(via(1, { highway: "footway" }, [[0, 0], [0, 1]])), "caminho de pedestre fica de fora");
  assert.ok(!Vias.viaAceita(via(1, { highway: "service", service: "parking_aisle" }, [[0, 0], [0, 1]])));
  assert.ok(!Vias.viaAceita(via(1, { highway: "residential", area: "yes" }, [[0, 0], [0, 1]])));

  // -------------------------------------------------------------------------------------------
  // gerarFeatures com um território sintético (~1,1 km x 1,1 km)
  // -------------------------------------------------------------------------------------------
  const t = { numero: 7, partes: [[[[-52.70, -26.10], [-52.689, -26.10], [-52.689, -26.09], [-52.70, -26.09], [-52.70, -26.10]]]] };
  const osm = {
    elements: [
      via(20, { highway: "track", surface: "dirt" }, [[-26.095, -52.71], [-26.095, -52.68]]),
      via(10, { highway: "unclassified", name: "Estrada Linha Teste", surface: "unpaved", operator: "x" }, [[-26.099, -52.695], [-26.091, -52.695]]),
      via(30, { highway: "secondary" }, [[-26.20, -52.80], [-26.21, -52.81]]),   // longe
      via(40, { highway: "path" }, [[-26.095, -52.70], [-26.095, -52.69]])        // classe ignorada
    ]
  };
  const feats = Vias.gerarFeatures(osm, [t], { margemM: 300, toleranciaM: 3 });
  assert.strictEqual(feats.length, 2);
  assert.deepStrictEqual(feats.map(f => f.properties.h), ["unclassified", "track"], "ordem: classe mais importante primeiro");
  assert.deepStrictEqual(feats[0].properties, { NUM_TERR: 7, h: "unclassified", n: "Estrada Linha Teste", s: "unpaved" });
  for (const f of feats) {
    assert.strictEqual(f.geometry.type, "LineString");
    for (const c of f.geometry.coordinates) {
      for (const v of c) assert.ok(Math.abs(v * 1e5 - Math.round(v * 1e5)) < 1e-6, "5 casas decimais");
    }
  }
  // O carreador de 3 km foi recortado: só ~1,1 km + 2 x 300 m de margem
  const lngs = feats[1].geometry.coordinates.map(c => c[0]);
  assert.ok(Math.min(...lngs) > -52.705 && Math.max(...lngs) < -52.684, "carreador recortado no contorno + margem");
  const texto = Vias.serializar(feats, "2026-01-01T00:00:00Z");
  const reparse = JSON.parse(texto);
  assert.match(reparse.fonte, /OpenStreetMap contributors \(ODbL\)/);
  assert.strictEqual(reparse.features.length, 2);

  // Download com cache: a segunda chamada não vai à rede; a consulta só leva caixa e filtro
  const os = require("os");
  const pastaCache = fs.mkdtempSync(path.join(os.tmpdir(), "vias-cache-"));
  const pedidos = [];
  const fetchFalso = async (url, init) => {
    pedidos.push({ url, corpo: decodeURIComponent(init.body) });
    if (pedidos.length === 1) return { ok: false, status: 502 };
    return { ok: true, text: async () => JSON.stringify(osm) };
  };
  const opBaixar = { tipos: ["track", "unclassified"], cache: pastaCache, prefixo: "teste", fetch: fetchFalso, semEspera: true };
  const baixado = await Osm.baixarMalhaViaria([-26.1, -52.7, -26.09, -52.69], opBaixar);
  assert.strictEqual(baixado.elements.length, 4);
  assert.strictEqual(pedidos.length, 2, "tenta outro servidor depois do HTTP 502");
  assert.notStrictEqual(pedidos[0].url, pedidos[1].url);
  assert.strictEqual(pedidos[1].corpo, 'data=[out:json][timeout:180];way["highway"~"^(track|unclassified)$"](-26.1,-52.7,-26.09,-52.69);out tags geom;');
  await Osm.baixarMalhaViaria([-26.1, -52.7, -26.09, -52.69], opBaixar);
  assert.strictEqual(pedidos.length, 2, "segunda vez vem do cache local");
  fs.rmSync(pastaCache, { recursive: true, force: true });

  // -------------------------------------------------------------------------------------------
  // --todos (spec 09 / Q1): todos os territórios, cada trecho uma vez, sem NUM_TERR
  // -------------------------------------------------------------------------------------------
  {
    // Dois territórios vizinhos (~1,1 km cada, lado a lado) e um carreador que atravessa os dois
    const a = { numero: 1, partes: [[[[-52.70, -26.10], [-52.689, -26.10], [-52.689, -26.09], [-52.70, -26.09], [-52.70, -26.10]]]] };
    const b = { numero: 2, partes: [[[[-52.689, -26.10], [-52.678, -26.10], [-52.678, -26.09], [-52.689, -26.09], [-52.689, -26.10]]]] };
    const osmVizinhos = {
      elements: [
        via(20, { highway: "track" }, [[-26.095, -52.72], [-26.095, -52.66]]),
        via(21, { highway: "track" }, [[-26.095, -52.72], [-26.095, -52.66]]),   // duplicada no OSM (mesma geometria)
        via(10, { highway: "residential", name: "Rua A" }, [[-26.099, -52.695], [-26.091, -52.695]]),
        via(30, { highway: "secondary" }, [[-26.20, -52.80], [-26.21, -52.81]])  // longe
      ]
    };
    const porTerritorio = Vias.gerarFeatures(osmVizinhos, [a, b], { margemM: 300, toleranciaM: 3 });
    const todos = Vias.gerarFeaturesTodos(osmVizinhos, [a, b], { margemM: 300, toleranciaM: 3 });
    assert.ok(porTerritorio.filter(f => f.properties.h === "track").length >= 2, "modo antigo repete o carreador por território");
    assert.strictEqual(todos.filter(f => f.properties.h === "track").length, 1, "--todos: o carreador que cruza dois territórios entra uma vez (e a cópia do OSM também some)");
    assert.strictEqual(todos.length, 2);
    assert.deepStrictEqual(todos.map(f => f.properties.h), ["residential", "track"], "ordem: classe mais importante primeiro");
    for (const f of todos) assert.ok(!("NUM_TERR" in f.properties), "sem território no trecho");
    assert.deepStrictEqual(todos[0].properties, { h: "residential", n: "Rua A" });
    // O trecho único cobre os dois territórios + margem (de ~-52,703 a ~-52,675)
    const lngs = todos[1].geometry.coordinates.map(c => c[0]);
    assert.ok(Math.min(...lngs) < -52.702 && Math.min(...lngs) > -52.706, "começa na margem do primeiro território");
    assert.ok(Math.max(...lngs) > -52.676 && Math.max(...lngs) < -52.672, "termina na margem do segundo território");
    assert.deepStrictEqual(Vias.gerarFeaturesTodos(osmVizinhos, [], {}), []);
    assert.strictEqual(JSON.parse(Vias.serializar(todos, "")).name, "vias");
  }

  // -------------------------------------------------------------------------------------------
  // Arquivo publicado (vias.geojson)
  // -------------------------------------------------------------------------------------------
  assert.ok(!fs.existsSync(path.join(RAIZ, "vias-rurais.geojson")), "o arquivo antigo (vias-rurais.geojson) foi substituído por vias.geojson");
  const geo = JSON.parse(ler("vias.geojson"));
  assert.strictEqual(geo.type, "FeatureCollection");
  assert.match(geo.fonte, /© OpenStreetMap contributors \(ODbL\)/, "crédito ODbL no arquivo");
  assert.ok(geo.features.length > 1000, "arquivo tem as vias de todos os territórios");
  const permitidos = new Set(["h", "n", "s"]);
  const repetidos = new Set();
  for (const f of geo.features) {
    for (const k of Object.keys(f.properties)) assert.ok(permitidos.has(k), `atributo não permitido no arquivo público: ${k}`);
    assert.ok(Vias.CLASSES_VIA.includes(f.properties.h), `classe inesperada: ${f.properties.h}`);
    assert.strictEqual(f.geometry.type, "LineString");
    assert.ok(f.geometry.coordinates.length >= 2);
    const chave = JSON.stringify([f.properties, f.geometry.coordinates]);
    assert.ok(!repetidos.has(chave), "cada trecho uma vez");
    repetidos.add(chave);
  }
  // Quase todo território (urbano ou rural) tem alguma via cruzando a sua caixa
  const territorios = Osm.carregarTerritorios(path.join(RAIZ, "territorios_nortpb.geojson"));
  const caixas = geo.features.map(f => Geo.caixaDePontos(f.geometry.coordinates.map(c => [c[1], c[0]])));
  const grade = Geo.criarGradeEspacial(caixas, 500);
  const semVias = territorios.filter(t => {
    const caixa = Geo.caixaDePontos(t.partes.flatMap(p => p[0]).map(c => [c[1], c[0]]));
    return Geo.buscarNaGrade(grade, caixa).length === 0;
  }).map(t => t.numero);
  assert.ok(semVias.length <= 2, `territórios sem nenhuma via: ${semVias.join(", ")}`);
  assert.ok(fs.statSync(path.join(RAIZ, "vias.geojson")).size < 2 * 1024 * 1024, "arquivo cabe na casca (< 2 MB)");

  // Na casca do service worker, com a mesma versão
  const sw = ler("sw.js");
  assert.ok(sw.includes("`./vias.geojson?v=${VERSAO}`"), "vias.geojson na casca do service worker");
  assert.ok(!sw.includes("vias-rurais.geojson"), "arquivo antigo fora da casca");
  assert.ok(ler("js/map.js").includes("vias.geojson?v=${this.VERSAO_QUADRAS_GEO}"), "map.js pede a mesma versão da casca");
  // Nenhum ponto de casa / KMZ entra por aqui
  assert.ok(!/kmz|kml/i.test(ler("scripts/rurais/gerar-vias-rurais.js").replace(/\/\*[\s\S]*?\*\//, "")), "gerador de vias não lê KML/KMZ");

  // -------------------------------------------------------------------------------------------
  // Camada no mapa do cartão e no mapa geral (Leaflet simulado)
  // -------------------------------------------------------------------------------------------
  const criarGrupo = opcoes => {
    const camadas = [];
    return {
      camadas, opcoes,
      addLayer(c) { camadas.push(c); return this; },
      removeLayer(c) { const i = camadas.indexOf(c); if (i >= 0) camadas.splice(i, 1); return this; },
      clearLayers() { camadas.length = 0; return this; },
      addTo() { return this; }
    };
  };
  // Projeção simples para pixels: 1 grau = 2^zoom * 256 / 360 px (suficiente para o teste)
  const criarMapa = (zoom, centro, tamanho = { x: 800, y: 600 }) => {
    const mapa = {
      zoom, centro, tamanho, eventos: {},
      getZoom() { return this.zoom; },
      getSize() { return this.tamanho; },
      escala() { return Math.pow(2, this.zoom) * 256 / 360; },
      latLngToContainerPoint(p) {
        const lat = Array.isArray(p) ? p[0] : p.lat, lng = Array.isArray(p) ? p[1] : p.lng;
        return { x: (lng - this.centro[1]) * this.escala() + this.tamanho.x / 2, y: (this.centro[0] - lat) * this.escala() + this.tamanho.y / 2 };
      },
      getBounds() {
        const dLng = this.tamanho.x / 2 / this.escala(), dLat = this.tamanho.y / 2 / this.escala();
        const criar = (s, o, n, l) => ({
          getSouth: () => s, getWest: () => o, getNorth: () => n, getEast: () => l,
          pad: f => criar(s - (n - s) * f, o - (l - o) * f, n + (n - s) * f, l + (l - o) * f),
          contains: q => { const lat = Array.isArray(q) ? q[0] : q.lat, lng = Array.isArray(q) ? q[1] : q.lng; return lat >= s && lat <= n && lng >= o && lng <= l; }
        });
        return criar(this.centro[0] - dLat, this.centro[1] - dLng, this.centro[0] + dLat, this.centro[1] + dLng);
      },
      hasLayer: () => true,
      on() { return this; }
    };
    return mapa;
  };
  const contexto = {
    console, Geo,
    L: {
      polyline: (pontos, opcoes) => ({ tipo: "linha", pontos, opcoes }),
      marker: (pos, opcoes) => ({ tipo: "rotulo", pos, opcoes, getLatLng: () => ({ lat: pos[0], lng: pos[1] }) }),
      divIcon: o => o,
      canvas: o => ({ canvas: true, pane: o.pane }),
      layerGroup: (camadas, opcoes) => criarGrupo(opcoes)
    },
    Utils: { escapeHtml: s => String(s) },
    App: { territorios: [] },
    fetch: async url => {
      contexto.urlPedida = url;
      return { ok: true, json: async () => geoTeste };
    }
  };
  // Duas ruas urbanas paralelas, perto uma da outra, uma estrada de terra e um trecho longe
  const geoTeste = {
    features: [
      { properties: { h: "unclassified", n: "Estrada A", s: "unpaved" }, geometry: { type: "LineString", coordinates: [[-52.600, -26.100], [-52.605, -26.101], [-52.610, -26.102]] } },
      { properties: { h: "trunk", n: "BR-158" }, geometry: { type: "LineString", coordinates: [[-52.6060, -26.0990], [-52.6060, -26.1050]] } },
      { properties: { h: "residential", n: "Rua das Flores" }, geometry: { type: "LineString", coordinates: [[-52.6040, -26.1000], [-52.6080, -26.1000]] } },
      { properties: { h: "residential", n: "Rua das Flores" }, geometry: { type: "LineString", coordinates: [[-52.6080, -26.1000], [-52.6085, -26.1000]] } },
      { properties: { h: "track" }, geometry: { type: "LineString", coordinates: [[-52.603, -26.103], [-52.604, -26.104]] } },
      { properties: { h: "residential", n: "Rua Longe" }, geometry: { type: "LineString", coordinates: [[-52.90, -26.25], [-52.91, -26.25]] } },
      { properties: { h: "track" }, geometry: { type: "Point", coordinates: [-52.6, -26.1] } }
    ]
  };
  vm.createContext(contexto);
  const Mapa = vm.runInContext(ler("js/map.js") + "\n;MapaTerritorios", contexto);

  const indice = Mapa.indexarVias(geoTeste);
  assert.strictEqual(indice.vias.length, 6, "ignora geometria que não é linha");
  assert.strictEqual(JSON.stringify(indice.vias[1].pontos), "[[-26.099,-52.606],[-26.105,-52.606]]", "converte [lng, lat] → [lat, lng]");
  assert.ok(indice.vias[1].ordem < indice.vias[0].ordem, "tronco antes de estrada municipal");
  assert.ok(indice.vias[0].comprimento > 900 && indice.vias[0].comprimento < 1100, "comprimento em metros");
  assert.deepStrictEqual(Geo.buscarNaGrade(indice.grade, [-26.26, -52.92, -26.24, -52.89]), [5], "índice em grade acha só o trecho da área");
  assert.strictEqual(Mapa.estiloVia({ classe: "unclassified", superficie: "unpaved" }).dashArray, "7 5", "estrada de terra tracejada");
  assert.strictEqual(Mapa.estiloVia({ classe: "unclassified", superficie: "asphalt" }).dashArray, null);
  assert.ok(Mapa.estiloVia({ classe: "trunk", superficie: "" }).weight > Mapa.estiloVia({ classe: "track", superficie: "" }).weight, "asfalto mais grosso que carreador");
  assert.strictEqual(Mapa.estiloVia({ classe: "secondary_link", superficie: "" }).color, Mapa.estiloVia({ classe: "secondary", superficie: "" }).color);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(Mapa.estiloViaUrbana())), { color: "#78716c", weight: 1.5, dashArray: null }, "estilo urbano: cinza fino");

  // Mapa do cartão
  const modal = criarMapa(17, [-26.1005, -52.6060]);
  Mapa.modalMap = modal;
  const grupoModal = Mapa.criarCamadaVias(modal);
  assert.strictEqual(grupoModal.opcoes.attribution, Mapa.ATRIBUICAO_OSM, "camada de vias leva o crédito do OSM (L12)");
  const estado = Mapa._estadoVias.get(modal);
  assert.strictEqual(estado.rendererContorno.pane, "viasContorno");
  assert.strictEqual(estado.renderer.pane, "vias");
  const linhasDe = g => g.camadas.filter(c => c.tipo === "linha");
  const nomesDe = g => g.camadas.filter(c => c.tipo === "rotulo").map(c => c.opcoes.icon.html.replace(/<[^>]+>/g, ""));
  const esperar = async () => { for (let i = 0; i < 3; i++) await new Promise(r => setImmediate(r)); };

  // Território urbano: também tem ruas (L1), em cinza fino, e os nomes a partir do zoom 16
  Mapa.territorioModalAtual = 5;
  Mapa.renderizarViasModal({ numero: 5, tipo: "Cidade" });
  await esperar();
  assert.strictEqual(contexto.urlPedida, `vias.geojson?v=${Mapa.VERSAO_QUADRAS_GEO}`, "cartão urbano também pede o arquivo de vias");
  let linhas = linhasDe(grupoModal);
  assert.strictEqual(linhas.length, 10, "5 trechos da área visível, cada um com contorno claro + traço (o trecho longe fica de fora)");
  assert.ok(linhas.every(l => l.opcoes.interactive === false && (l.opcoes.renderer === estado.renderer || l.opcoes.renderer === estado.rendererContorno)), "canvas, sem interação");
  assert.ok(linhas.filter(l => l.opcoes.renderer === estado.renderer).every(l => l.opcoes.color === "#78716c" && l.opcoes.weight === 1.5), "urbano: todas em cinza fino");
  let nomes = nomesDe(grupoModal);
  assert.strictEqual(nomes.filter(n => n === "Rua das Flores").length, 1, "um rótulo por nome na área visível");
  assert.ok(nomes.includes("BR-158") && nomes.includes("Estrada A"), JSON.stringify(nomes));
  assert.ok(grupoModal.camadas.filter(c => c.tipo === "rotulo").every(r => r.opcoes.pane === "rotulosQuadras" && r.opcoes.interactive === false));
  modal.zoom = 15.5;
  Mapa.atualizarViasVisiveis(modal);
  assert.strictEqual(nomesDe(grupoModal).length, 0, "urbano abaixo do zoom 16: sem nomes");

  // Território rural: estilo das estradas (spec 07) e nomes a partir do zoom 14
  Mapa.territorioModalAtual = 18;
  modal.zoom = 14;
  Mapa.renderizarViasModal({ numero: 18, tipo: "Rural" });
  await esperar();
  linhas = linhasDe(grupoModal).filter(l => l.opcoes.renderer === estado.renderer);
  assert.ok(linhas.some(l => l.opcoes.dashArray === "7 5"), "rural: estrada de terra tracejada");
  assert.ok(linhas.some(l => l.opcoes.color === "#b45309"), "rural: tronco em destaque");
  assert.ok(nomesDe(grupoModal).length >= 1, "rural no zoom 14: nomes visíveis");
  modal.zoom = 13;
  Mapa.atualizarNomesVias(modal);
  assert.strictEqual(nomesDe(grupoModal).length, 0, "rural abaixo do zoom 14: sem nomes");

  // Movimento: tira o que saiu da área e inclui o que entrou
  modal.zoom = 16;
  modal.centro = [-26.25, -52.905];
  Mapa.atualizarViasVisiveis(modal);
  assert.strictEqual(linhasDe(grupoModal).length, 2, "só o trecho da nova área");

  // Número de quadra tem prioridade: o nome que cairia em cima dele não aparece
  modal.centro = [-26.1005, -52.6060];
  modal.zoom = 17;
  Mapa.territorioModalAtual = 5;
  Mapa.renderizarViasModal({ numero: 5, tipo: "Cidade" });
  await esperar();
  const acharRotulo = nome => grupoModal.camadas.find(c => c.tipo === "rotulo" && c.opcoes.icon.html.includes(nome));
  const livre = acharRotulo("Estrada A");
  assert.ok(livre, "Estrada A tem nome sem obstáculo");
  const meio = livre.pos;
  const elQuadra = { classList: { contains: () => false } };
  Mapa._rotulosModal = [{ marker: { getElement: () => elQuadra, getLatLng: () => ({ lat: meio[0], lng: meio[1] }) }, texto: "12", escala: 0.8 }];
  Mapa.atualizarNomesVias(modal);
  const desviado = acharRotulo("Estrada A");
  if (desviado) {
    const pq = modal.latLngToContainerPoint(meio), pe = modal.latLngToContainerPoint(desviado.pos);
    const larguraEstrada = "Estrada A".length * 11 * 0.6 + 6;
    assert.ok(Math.abs(pe.x - pq.x) > larguraEstrada / 2 || Math.abs(pe.y - pq.y) > 10, "nome de rua não cobre o número da quadra");
  }
  Mapa._rotulosModal = [];

  // Trocar de cartão antes do arquivo chegar não desenha no cartão errado
  Mapa._viasPromessa = null;
  Mapa._vias = null;
  for (const camadas of estado.desenhadas.values()) camadas.forEach(c => grupoModal.removeLayer(c));
  estado.desenhadas.clear();
  grupoModal.clearLayers();
  Mapa.territorioModalAtual = 18;
  Mapa.renderizarViasModal({ numero: 18, tipo: "Rural" });
  Mapa.territorioModalAtual = 20;
  await esperar();
  assert.strictEqual(linhasDe(grupoModal).length, 0, "não desenha vias de outro cartão");

  // Sem o arquivo (falha de rede sem cache): não quebra e tenta de novo depois
  Mapa._viasPromessa = null;
  contexto.fetch = async () => { throw new Error("offline"); };
  Mapa.territorioModalAtual = 18;
  Mapa.renderizarViasModal({ numero: 18, tipo: "Rural" });
  await esperar();
  assert.strictEqual(Mapa._viasPromessa, null, "falha não fica guardada");
  contexto.fetch = async () => ({ ok: true, json: async () => geoTeste });
  await Mapa.carregarVias();

  // Mapa geral (L2): vias só a partir do zoom de detalhes, estilo urbano
  const geral = criarMapa(14, [-26.1005, -52.6060]);
  const grupoGeral = Mapa.criarCamadaVias(geral);
  Mapa.atualizarViasVisiveis(geral);
  assert.strictEqual(linhasDe(grupoGeral).length, 0, "mapa geral afastado: sem vias");
  geral.zoom = Mapa.ZOOM_MIN_DETALHES;
  Mapa.atualizarViasVisiveis(geral);
  assert.ok(linhasDe(grupoGeral).length >= 8, "mapa geral de perto: vias da área visível");
  assert.strictEqual(nomesDe(grupoGeral).length, 0, "nomes no mapa geral só a partir do zoom 16");
  geral.zoom = 17;
  Mapa.atualizarViasVisiveis(geral);
  assert.ok(nomesDe(grupoGeral).length >= 1);

  // Crédito do OSM nas quadras (cartão e mapa geral) e rótulo do seletor
  const fonteMapa = ler("js/map.js");
  assert.ok(/modalQuadrasGeoLayer = L\.layerGroup\(\[\], \{ attribution: this\.ATRIBUICAO_OSM \}\)/.test(fonteMapa), "quadras do cartão com crédito OSM");
  assert.ok(/this\.quadrasGeoLayer = L\.layerGroup\(\[\], \{ attribution: this\.ATRIBUICAO_OSM \}\)/.test(fonteMapa), "quadras do mapa geral com crédito OSM");
  assert.ok(fonteMapa.includes('"Ruas e estradas": this.modalViasLayer'), "seletor de camadas: Ruas e estradas");
  assert.ok(!/ViasRurais|viasRurais/.test(fonteMapa), "nomes antigos (rurais) renomeados");

  // Fundo de papel fixo por baixo dos ladrilhos (spec 09 / Q2) e "Sem mapa" entre as opções
  assert.ok(/"Sem mapa": this\.criarFundoNeutro\(\)/.test(fonteMapa));
  const css = ler("css/styles.css");
  assert.ok(/\.mapa-sem-fundo\s*\{/.test(css));
  assert.ok(/\.leaflet-container \{[^}]*background: #f3efe6;/.test(css), "cor de papel sempre no contêiner do mapa");

  console.log("vias: ok");
})().catch(e => { console.error(e); process.exit(1); });
