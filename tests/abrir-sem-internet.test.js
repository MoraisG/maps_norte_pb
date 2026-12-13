/**
 * Spec 09 / L5 e Q3 — app aberto continua offline; reabrir sem internet só até 1 h depois da
 * última confirmação do servidor.
 * - js/api.js: limite de 15 s (AbortController) vira erro de rede; sessão ausente/401 vira erro
 *   semSessao (que a fila guarda).
 * - js/app.js: tentarModoLocal({ forcar }), janela de 1 h (confirmadoEm), sessão vencida com o app
 *   aberto (sem tela de login), faixa "Conexão voltou — entrar" no lugar do location.reload(),
 *   tentativas limitadas do botão do Google e confirmadoEm gravado no retrato (inclusive no
 *   "não modificado", L11).
 * DOM, armazenamento e Leaflet são simulados; nada vai à rede.
 */
const fs = require("fs"), vm = require("vm"), path = require("path"), assert = require("assert");
const RAIZ = path.join(__dirname, "..");
const ler = arq => fs.readFileSync(path.join(RAIZ, arq), "utf8");
const esperar = async (n = 4) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };
const MIN = 60000;

// ---------------------------------------------------------------------------------------------
// Ambiente comum: relógio controlado, temporizadores manuais, sessionStorage e eventos da janela
// ---------------------------------------------------------------------------------------------
function criarAmbiente() {
  let agora = Date.parse("2026-12-12T12:00:00Z");
  const temporizadores = [];
  let proximoId = 1;
  const ouvintesJanela = {};
  const armazem = new Map();
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...a) { a.length ? super(...a) : super(agora); }
    static now() { return agora; }
  }
  const amb = {
    get agora() { return agora; },
    avancar(ms) {
      agora += ms;
      for (const t of temporizadores.slice()) {
        if (t.quando <= agora && !t.cancelado) { t.cancelado = true; t.fn(); }
      }
    },
    temporizadores,
    sessionStorage: {
      getItem: k => (armazem.has(k) ? armazem.get(k) : null),
      setItem: (k, v) => armazem.set(k, String(v)),
      removeItem: k => armazem.delete(k)
    },
    window: {
      addEventListener: (tipo, fn) => { (ouvintesJanela[tipo] = ouvintesJanela[tipo] || []).push(fn); },
      dispatchEvent: ev => { (ouvintesJanela[ev.type] || []).forEach(fn => fn(ev)); return true; }
    },
    disparar: tipo => (ouvintesJanela[tipo] || []).forEach(fn => fn({ type: tipo })),
    navigator: { onLine: true },
    setTimeout: (fn, ms) => { const t = { id: proximoId++, quando: agora + (ms || 0), fn }; temporizadores.push(t); return t.id; },
    clearTimeout: id => { const t = temporizadores.find(x => x.id === id); if (t) t.cancelado = true; },
    Date: FakeDate,
    CustomEvent: class { constructor(type) { this.type = type; } }
  };
  return amb;
}

// ---------------------------------------------------------------------------------------------
// js/api.js
// ---------------------------------------------------------------------------------------------
async function testarApi() {
  const amb = criarAmbiente();
  let abortados = 0;
  let responder = null;    // null = fica pendurado até o abort
  const contexto = vm.createContext({
    console, JSON, Promise, Error, String, Number,
    window: amb.window, navigator: amb.navigator, sessionStorage: amb.sessionStorage,
    setTimeout: amb.setTimeout, clearTimeout: amb.clearTimeout, Date: amb.Date, CustomEvent: amb.CustomEvent,
    AbortController: class {
      constructor() {
        const ouvintes = [];
        this.signal = { aborted: false, addEventListener: (t, fn) => ouvintes.push(fn) };
        this.abort = () => { this.signal.aborted = true; abortados++; ouvintes.forEach(fn => fn()); };
      }
    },
    fetch: (url, init) => new Promise((resolve, reject) => {
      if (responder) return resolve(responder());
      init.signal.addEventListener("abort", () => reject(Object.assign(new Error("abortado"), { name: "AbortError" })));
    })
  });
  vm.runInContext(ler("js/api.js") + "\n;globalThis.__Api = ApiClient;", contexto);
  const Api = contexto.__Api;
  let expirou = 0;
  amb.window.addEventListener("sessao-expirada", () => { expirou++; });

  assert.strictEqual(Api.LIMITE_ESPERA_MS, 15000, "limite de 15 s nas chamadas da API");
  Api.salvarSessao("tok", { email: "ana@x.test" }, amb.agora + 60 * MIN);

  // Sinal fraco: a chamada fica pendurada; aos 15 s é cancelada e sai como falha de rede
  const pendurada = Api.request("territorios/listar", {});
  let resultado = null;
  pendurada.then(() => { resultado = "ok"; }, e => { resultado = e; });
  await esperar();
  amb.avancar(14999);
  await esperar();
  assert.strictEqual(resultado, null, "antes do limite continua esperando");
  amb.avancar(1);
  await esperar();
  assert.ok(resultado instanceof Error && resultado.semRede === true, "tempo esgotado = erro de rede (semRede), que a fila já trata");
  assert.strictEqual(abortados, 1);
  assert.ok(amb.temporizadores.filter(t => !t.cancelado).length === 0, "nenhum temporizador sobrando");

  // Resposta dentro do prazo: o temporizador é desligado
  responder = () => ({ ok: true, json: async () => ({ sucesso: true, valor: 7 }) });
  assert.strictEqual((await Api.request("territorios/listar", {})).valor, 7);
  assert.ok(amb.temporizadores.filter(t => !t.cancelado).length === 0, "temporizador desligado depois da resposta");

  // 401 do servidor: avisa a sessão vencida e devolve erro semSessao (código 401)
  responder = () => ({ ok: true, json: async () => ({ sucesso: false, codigo: 401, erro: "Sessão expirada." }) });
  const e401 = await Api.request("quadras/salvar", {}).catch(e => e);
  assert.strictEqual(e401.codigo, 401);
  assert.strictEqual(e401.semSessao, true, "401 sai como semSessao");
  assert.strictEqual(expirou, 1, "evento sessao-expirada disparado");
  assert.strictEqual(Api.obterTokenSessao(), null, "sessão local limpa");

  // Sem token (com rede): evento + erro semSessao; sem rede: erro de rede, sem evento
  const semToken = await Api.request("quadras/salvar", {}).catch(e => e);
  assert.strictEqual(semToken.semSessao, true);
  assert.strictEqual(expirou, 2);
  amb.navigator.onLine = false;
  const semRede = await Api.request("quadras/salvar", {}).catch(e => e);
  assert.strictEqual(semRede.semRede, true);
  assert.strictEqual(expirou, 2, "sem rede não avisa sessão vencida");
}

// ---------------------------------------------------------------------------------------------
// js/fila.js: escrita com sessão vencida vai para a fila (não é descartada)
// ---------------------------------------------------------------------------------------------
async function testarFila() {
  const Armazenamento = require(path.join(RAIZ, "js", "armazenamento.js"));
  await Armazenamento.limparTudo();
  global.Armazenamento = Armazenamento;
  global.navigator = { onLine: true };
  let erro = () => Object.assign(new Error("Sessão expirada."), { codigo: 401, semSessao: true });
  global.ApiClient = { obterTokenSessao: () => "x", request: async () => { throw erro(); } };
  delete require.cache[require.resolve(path.join(RAIZ, "js", "fila.js"))];
  const Fila = require(path.join(RAIZ, "js", "fila.js"));
  assert.deepStrictEqual(await Fila.enviar("quadras/salvar", { n: 1 }, "quadras:1", "ana@x.test"), { enfileirado: true }, "sessão vencida: marcação guardada na fila");
  assert.deepStrictEqual(await Fila.contar("ana@x.test"), { pendentes: 1, recusados: 0, semLogin: 0 });
  const r = await Fila.descarregar("ana@x.test");
  assert.strictEqual(r.precisaLogin, true, "descarga com sessão vencida espera o login");
  assert.deepStrictEqual(await Fila.contar("ana@x.test"), { pendentes: 1, recusados: 0, semLogin: 0 }, "nada se perde");
  erro = () => Object.assign(new Error("Território devolvido."), { codigo: 403 });
  await assert.rejects(Fila.enviar("quadras/salvar", { n: 2 }, "quadras:2", "ana@x.test"), /devolvido/, "recusa do servidor continua indo para quem chamou");
  await Armazenamento.limparTudo();
}

// ---------------------------------------------------------------------------------------------
// js/app.js
// ---------------------------------------------------------------------------------------------
function criarElemento(id) {
  const classes = new Set(id === "view-app" ? ["hidden"] : []);
  return {
    id, hidden: id !== "view-app" && id !== "view-login" ? true : false, textContent: "", innerHTML: "", style: {}, dataset: {},
    classList: { add: c => classes.add(c), remove: c => classes.delete(c), toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)), contains: c => classes.has(c) },
    classes,
    addEventListener() {}, setAttribute() {}, removeAttribute() {}, querySelector: () => null
  };
}

function carregarApp(amb, retratoInicial) {
  const elementos = new Map();
  const el = id => { if (!elementos.has(id)) elementos.set(id, criarElemento(id)); return elementos.get(id); };
  const banco = new Map();
  if (retratoInicial) banco.set("retrato", JSON.parse(JSON.stringify(retratoInicial)));
  const gravacoes = [];
  const toasts = [];
  const contagens = { reload: 0, login: 0, listar: 0, botaoGoogle: 0 };
  let respostaListar = () => ({ sucesso: true, naoModificado: true });
  const respostas = {};
  const contexto = {
    console, JSON, Promise, Error, String, Number, Object, Array, Set, Map, Math, Boolean, RegExp,
    Date: amb.Date, setTimeout: amb.setTimeout, clearTimeout: amb.clearTimeout,
    navigator: amb.navigator, window: amb.window, sessionStorage: amb.sessionStorage,
    location: { reload: () => { contagens.reload++; }, hash: "" },
    document: {
      getElementById: el,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      hidden: false
    },
    Element: class {},
    Armazenamento: {
      ler: async chave => (banco.has(chave) ? JSON.parse(JSON.stringify(banco.get(chave))) : null),
      gravar: async (chave, valor) => { banco.set(chave, JSON.parse(JSON.stringify(valor))); gravacoes.push(chave); },
      definirDono: async () => false,
      remover: async () => {},
      limparTudo: async () => { banco.clear(); }
    },
    FilaEscrita: {
      definirOuvinte() {},
      contar: async () => ({ pendentes: 0, recusados: 0, semLogin: 0 }),
      listarSemLogin: async () => [],
      descarregar: async () => ({ enviados: 0, recusados: 0, restantes: 0, precisaLogin: false })
    },
    ApiClient: {
      sessao: null,
      getClientId: () => "cliente",
      obterTokenSessao() { return this.sessao; },
      obterUsuarioSessao: () => null,
      limparSessaoLocal() { this.sessao = null; },
      salvarSessao(token) { this.sessao = token; },
      request: async rota => {
        if (rota === "territorios/listar") { contagens.listar++; return respostaListar(); }
        if (respostas[rota]) return respostas[rota]();
        return { sucesso: true };
      }
    },
    Utils: { mostrarToast: (m, t) => toasts.push({ m, t }), estaOcupado: () => false, sinalizarOcupado: () => {}, calcularDiasDesdeData: () => 999, DIAS_QUARENTENA_DEVOLUCAO: 120 },
    MapaTerritorios: { inicializado: false, territorioModalAtual: null, fecharModalTerritorio() {}, definirChaveEsri() {} },
    ModalPredios: { atualizarSeAberto() {} },
    ModalM3: {}
  };
  vm.createContext(contexto);
  vm.runInContext(ler("js/app.js") + "\n;globalThis.__App = App;", contexto);
  const App = contexto.__App;
  // Partes de tela fora do escopo deste teste
  App.aplicarListaTerritoriosServidor = function (lista) { this.territorios = lista; };
  App.alternarAba = () => {};
  App.configurarEventosUI = () => {};
  App.registrarServiceWorker = () => {};
  App.atualizarBarraSelecaoFlutuante = () => {};
  App.pode = () => false;
  return {
    App, contexto, el, banco, gravacoes, toasts, contagens, respostas,
    definirListar: fn => { respostaListar = fn; }
  };
}

const ANA = { nome: "Ana", email: "ana@x.test", perfil: "PUBLICADOR" };
const retratoCom = (confirmadoEm, salvoEm, emMinhaPosse = true) => ({
  versao: "v1", salvoEm, confirmadoEm, usuario: ANA,
  territorios: [{ numero: 7, emMinhaPosse, statusReal: "OCUPADO" }, { numero: 8, emMinhaPosse: false, statusReal: "DISPONÍVEL" }]
});

async function testarApp() {
  // --- Regra da janela de 1 h (função pura) ---
  {
    const amb = criarAmbiente();
    const { App } = carregarApp(amb);
    const agora = amb.agora;
    assert.strictEqual(App.JANELA_ABRIR_SEM_INTERNET_MIN, 60);
    assert.strictEqual(App.podeAbrirSemInternet(retratoCom(agora - 59 * MIN, 0), agora), true, "59 min: dentro da janela");
    assert.strictEqual(App.podeAbrirSemInternet(retratoCom(agora - 60 * MIN, 0), agora), true, "60 min: ainda vale");
    assert.strictEqual(App.podeAbrirSemInternet(retratoCom(agora - 61 * MIN, 0), agora), false, "61 min: fora da janela");
    assert.strictEqual(App.podeAbrirSemInternet(retratoCom(agora + 5 * MIN, 0), agora), false, "confirmação no futuro (relógio mexido) não vale");
    assert.strictEqual(App.podeAbrirSemInternet(retratoCom(undefined, agora), agora), false, "retrato antigo, sem confirmadoEm, não vale");
    assert.strictEqual(App.podeAbrirSemInternet(retratoCom(agora - MIN, 0, false), agora), false, "sem cartão com o usuário não vale");
    assert.strictEqual(App.podeAbrirSemInternet(null, agora), false);
  }

  // --- "Abrir sem internet" dentro da janela: entra no modo local com os cartões do usuário ---
  {
    const amb = criarAmbiente();
    const { App, el } = carregarApp(amb, retratoCom(Date.parse("2026-12-12T11:20:00Z"), Date.parse("2026-12-12T11:20:00Z")));
    amb.navigator.onLine = true;   // sinal fraco: o aparelho diz que está online
    assert.strictEqual(await App.tentarModoLocal(), false, "sem forcar e com o aparelho online: caminho antigo não age");
    assert.strictEqual(await App.tentarModoLocal({ forcar: true }), true, "40 min depois da última confirmação: abre");
    assert.strictEqual(App.modoLocal, true);
    assert.strictEqual(App._origemModoLocal, "forcado");
    assert.deepStrictEqual(App.territorios.map(t => t.numero), [7], "só os cartões que estão com o usuário");
    assert.ok(el("view-login").classes.has("hidden") && !el("view-app").classes.has("hidden"), "foi para a tela do app");
    await esperar();
    assert.strictEqual(el("faixa-reconexao").hidden, false, "faixa explica que as marcações esperam o login");
    assert.match(el("faixa-reconexao-texto").textContent, /sem internet/i);
  }

  // --- Fora da janela: não abre e mostra a orientação ---
  {
    const amb = criarAmbiente();
    const { App, el } = carregarApp(amb, retratoCom(Date.parse("2026-12-12T10:50:00Z"), Date.parse("2026-12-12T11:59:00Z")));
    assert.strictEqual(await App.tentarModoLocal({ forcar: true }), false, "70 min depois: não abre (mesmo com salvoEm recente)");
    assert.strictEqual(App.modoLocal, false);
    await App.abrirSemInternet();
    assert.strictEqual(el("login-sem-internet").hidden, false);
    assert.strictEqual(el("login-sem-internet-msg").textContent, "Sem conexão. Abra o app com internet antes de sair para o campo e mantenha-o aberto.");
    assert.strictEqual(el("btn-abrir-sem-internet").hidden, true, "sem o botão fora da janela");
  }

  // --- Caminho antigo (aparelho em modo avião) segue com 30 dias, sem a janela de 1 h ---
  {
    const amb = criarAmbiente();
    const dezDias = amb.agora - 10 * 86400000;
    const { App } = carregarApp(amb, retratoCom(dezDias, dezDias));
    amb.navigator.onLine = false;
    assert.strictEqual(await App.tentarModoLocal(), true, "modo avião, retrato de 10 dias: abre como antes");
    assert.strictEqual(App._origemModoLocal, "retrato");
  }
  {
    const amb = criarAmbiente();
    const velho = amb.agora - 31 * 86400000;
    const { App } = carregarApp(amb, retratoCom(velho, velho));
    amb.navigator.onLine = false;
    assert.strictEqual(await App.tentarModoLocal(), false, "modo avião, retrato de 31 dias: não abre");
  }

  // --- Botão do Google: depois de 8 s sem o script, oferece abrir sem internet; tentativas limitadas ---
  {
    const amb = criarAmbiente();
    const { App, el } = carregarApp(amb, retratoCom(Date.parse("2026-12-12T11:30:00Z"), 0));
    App.inicializarBotaoGoogle();
    for (let i = 0; i < 19; i++) amb.avancar(400);
    await esperar();
    assert.strictEqual(el("login-sem-internet").hidden, true, "antes de 8 s ainda espera o Google");
    amb.avancar(400);
    await esperar();
    assert.strictEqual(el("login-sem-internet").hidden, false, "8 s sem o botão do Google: mostra a opção");
    assert.strictEqual(el("btn-abrir-sem-internet").hidden, false, "dentro da janela: botão Abrir sem internet");
    for (let i = 0; i < 200; i++) amb.avancar(2000);
    const pendentes = amb.temporizadores.filter(t => !t.cancelado).length;
    assert.strictEqual(pendentes, 0, "para de tentar (antes tentava a cada 400 ms para sempre)");
  }

  // --- App aberto: sessão vencida (401) não leva ao login; dados continuam na tela ---
  {
    const amb = criarAmbiente();
    const { App, el, contagens } = carregarApp(amb);
    App.usuarioAtual = ANA;
    App.territorios = [{ numero: 7, emMinhaPosse: true }, { numero: 8 }];
    el("view-login").classList.add("hidden");
    App.init();
    amb.disparar("sessao-expirada");
    await esperar();
    assert.strictEqual(App.modoLocal, true, "passa ao modo local");
    assert.strictEqual(App._origemModoLocal, "sessao");
    assert.strictEqual(App.usuarioAtual, ANA, "usuário continua");
    assert.strictEqual(App.territorios.length, 2, "todos os cartões que estavam na tela continuam");
    assert.ok(el("view-login").classes.has("hidden"), "não foi para a tela de login");
    assert.strictEqual(el("faixa-reconexao").hidden, false, "faixa com Entrar");
    assert.match(el("faixa-reconexao-texto").textContent, /Sessão encerrada/);
    assert.strictEqual(App.semConexao(), true, "solicitar/devolver avisam que precisam de conexão");
    // Mais eventos (outras chamadas sem sessão) não mudam nada
    amb.disparar("sessao-expirada");
    assert.ok(el("view-login").classes.has("hidden"));
    // Passa muito tempo: continua aberto (sem limite de tempo)
    amb.avancar(5 * 60 * MIN);
    await esperar();
    assert.strictEqual(App.modoLocal, true);

    // Rede cai e volta: em vez de recarregar, a faixa "Conexão voltou — entrar"
    amb.navigator.onLine = false;
    amb.disparar("offline");
    await esperar();
    assert.strictEqual(el("faixa-reconexao").hidden, true, "sem rede: só a faixa de sem conexão");
    assert.strictEqual(el("faixa-offline").hidden, false);
    amb.navigator.onLine = true;
    amb.disparar("online");
    await esperar();
    assert.strictEqual(contagens.reload, 0, "não recarrega a página (não interrompe a visita)");
    assert.strictEqual(el("faixa-reconexao").hidden, false);
    assert.match(el("faixa-reconexao-texto").textContent, /Conexão voltou/);
    assert.strictEqual(el("faixa-offline").hidden, true, "uma faixa só");

    // Entrar: com o script do Google carregado, vai ao login sem recarregar; fila fica no aparelho
    amb.window.google = { accounts: { id: { initialize() {}, renderButton() {} } } };
    await App.entrarDeNovo();
    assert.strictEqual(contagens.reload, 0);
    assert.strictEqual(App.modoLocal, false);
    assert.strictEqual(App.usuarioAtual, null);
    assert.ok(!el("view-login").classes.has("hidden"), "tela de login");
  }

  // --- App sem dados na tela: sessão vencida vai ao login, como antes ---
  {
    const amb = criarAmbiente();
    const { App, el } = carregarApp(amb);
    App.usuarioAtual = ANA;
    App.territorios = [];
    App.init();
    amb.disparar("sessao-expirada");
    assert.strictEqual(App.modoLocal, false);
    assert.strictEqual(App.usuarioAtual, null);
    assert.match(el("login-alert-msg").textContent, /sessão expirou/);
  }

  // --- Modo local por modo avião: a rede voltar não recarrega mais ---
  {
    const amb = criarAmbiente();
    const dia = amb.agora - 86400000;
    const { App, el, contagens } = carregarApp(amb, retratoCom(dia, dia));
    amb.navigator.onLine = false;
    App.init();
    await esperar(8);
    assert.strictEqual(App.modoLocal, true);
    amb.navigator.onLine = true;
    amb.disparar("online");
    await esperar();
    assert.strictEqual(contagens.reload, 0, "sem location.reload()");
    assert.strictEqual(el("faixa-reconexao").hidden, false);
    // Sem o script do Google (não carregou offline), Entrar recarrega para ter o botão de login
    await App.entrarDeNovo();
    assert.strictEqual(contagens.reload, 1);
  }

  // --- confirmadoEm: gravado no login, na sincronização e no "não modificado" (L11) ---
  {
    const amb = criarAmbiente();
    const antigo = amb.agora - 3 * 86400000;
    const { App, banco, definirListar, contagens, respostas } = carregarApp(amb, retratoCom(antigo, antigo));
    respostas["auth/login"] = () => ({ sucesso: true, sessionToken: "tok", usuario: ANA, expiraEm: amb.agora + 60 * MIN });
    definirListar(() => { throw Object.assign(new Error("Sem conexão"), { semRede: true }); });
    // Login aceito, mesmo com a sincronização seguinte falhando (sinal fraco)
    amb.avancar(1000);
    const loginEm = amb.agora;
    await App.processarCallbackGoogle({ credential: "jwt" });
    await esperar(10);
    assert.strictEqual(banco.get("retrato").confirmadoEm, loginEm, "login grava confirmadoEm no retrato");
    assert.strictEqual(App.podeAbrirSemInternet(banco.get("retrato"), loginEm + 30 * MIN), true, "e abre a janela de 1 h");

    // "Não modificado": renova confirmadoEm e salvoEm (antes o retrato não era regravado)
    amb.avancar(20 * MIN);
    definirListar(() => ({ sucesso: true, naoModificado: true }));
    await App.sincronizarDados({ silencioso: true });
    await esperar(6);
    assert.strictEqual(banco.get("retrato").confirmadoEm, amb.agora, "naoModificado renova confirmadoEm");
    assert.strictEqual(banco.get("retrato").salvoEm, amb.agora, "naoModificado renova salvoEm (L11)");
    assert.deepStrictEqual(banco.get("retrato").territorios.map(t => t.numero), [7, 8], "lista preservada");

    // Sincronização com mudança: grava a lista nova com a confirmação
    amb.avancar(10 * MIN);
    definirListar(() => ({ sucesso: true, versao: "v2", territorios: [{ numero: 7, emMinhaPosse: true, wkt: "" }] }));
    await App.sincronizarDados({ silencioso: true });
    await esperar(6);
    assert.strictEqual(banco.get("retrato").confirmadoEm, amb.agora);
    assert.strictEqual(banco.get("retrato").versao, "v2");

    // Falha de rede não renova
    const confirmado = banco.get("retrato").confirmadoEm;
    amb.avancar(10 * MIN);
    definirListar(() => { throw Object.assign(new Error("Sem conexão"), { semRede: true }); });
    await App.sincronizarDados({ silencioso: true });
    await esperar(6);
    assert.strictEqual(banco.get("retrato").confirmadoEm, confirmado, "sem resposta válida, confirmadoEm não muda");

    // Uma marcação depois (sem sincronização) não apaga a confirmação gravada
    await App.salvarRetratoLocal();
    assert.strictEqual(banco.get("retrato").confirmadoEm, confirmado);
    assert.ok(contagens.listar >= 3);
  }
}

// ---------------------------------------------------------------------------------------------
// Aparelho compartilhado (achados F4–F7 do scan de segurança de 2026-12-13)
// ---------------------------------------------------------------------------------------------
function adiado() {
  let resolver;
  const promessa = new Promise(r => { resolver = r; });
  return { promessa, resolver };
}

async function testarAparelhoCompartilhado() {
  // --- F5: renovação de sessão que volta depois do logout (ou do login de outra pessoa) ---
  for (const cenario of ["logout", "outro-login"]) {
    const amb = criarAmbiente();
    const respostasFetch = [];
    const contexto = vm.createContext({
      console, JSON, Promise, Error, String, Number,
      window: amb.window, navigator: amb.navigator, sessionStorage: amb.sessionStorage,
      setTimeout: amb.setTimeout, clearTimeout: amb.clearTimeout, Date: amb.Date, CustomEvent: amb.CustomEvent,
      AbortController: class { constructor() { this.signal = { addEventListener() {} }; this.abort = () => {}; } },
      fetch: (url, init) => {
        const d = adiado();
        respostasFetch.push({ corpo: JSON.parse(init.body), d });
        return d.promessa;
      }
    });
    vm.runInContext(ler("js/api.js") + "\n;globalThis.__Api = ApiClient;", contexto);
    const Api = contexto.__Api;
    Api.salvarSessao("T1", { email: "ana@x.test" }, amb.agora + 5 * MIN); // dentro da janela de renovação
    const req = Api.request("territorios/listar", {}).catch(e => e);
    await esperar();
    assert.strictEqual(respostasFetch[0].corpo.rota, "auth/refresh");
    if (cenario === "logout") Api.limparSessaoLocal();
    else Api.salvarSessao("B1", { email: "bia@x.test" }, amb.agora + 60 * MIN);
    respostasFetch[0].d.resolver({ ok: true, json: async () => ({ sucesso: true, renovada: true, sessionToken: "T2", expiraEm: amb.agora + 60 * MIN }) });
    await esperar(6);
    for (const r of respostasFetch.slice(1)) r.d.resolver({ ok: true, json: async () => ({ sucesso: true }) });
    await req;
    if (cenario === "logout") {
      assert.strictEqual(amb.sessionStorage.getItem("AUTH_SESSION_TOKEN"), null, "token renovado não volta depois do logout");
    } else {
      assert.strictEqual(amb.sessionStorage.getItem("AUTH_SESSION_TOKEN"), "B1", "a sessão de quem entrou não é trocada pela da conta anterior");
      assert.ok(respostasFetch.slice(1).every(r => r.corpo.sessionToken !== "T2"), "nenhuma chamada sai com o token da conta anterior");
    }
  }

  // --- F6: resposta atrasada da sincronização da conta que saiu ---
  {
    const amb = criarAmbiente();
    const { App, contexto, banco, respostas, definirListar } = carregarApp(amb, null);
    const BIA = { nome: "Bia", email: "bia@x.test", perfil: "PUBLICADOR" };
    contexto.Armazenamento.definirDono = async () => { banco.clear(); return true; };
    respostas["auth/login"] = () => ({ sucesso: true, sessionToken: "tA", usuario: ANA, expiraEm: amb.agora + 60 * MIN });
    const listarAna = adiado();
    let chamadasListar = 0;
    definirListar(() => (++chamadasListar === 1 ? listarAna.promessa : { sucesso: true, versao: "vB", territorios: [{ numero: 30, emMinhaPosse: true, wkt: "" }] }));
    await App.processarCallbackGoogle({ credential: "jwt-ana" });
    await esperar(10);
    assert.strictEqual(chamadasListar, 1, "sincronização da Ana a caminho");
    // Ana sai (sem esperar a resposta) e a Bia entra na mesma aba
    App.sairParaTelaLogin();
    respostas["auth/login"] = () => ({ sucesso: true, sessionToken: "tB", usuario: BIA, expiraEm: amb.agora + 60 * MIN });
    await App.processarCallbackGoogle({ credential: "jwt-bia" });
    await esperar(10);
    assert.strictEqual(chamadasListar, 2, "a sincronização pendente da Ana não impede a da Bia");
    assert.deepStrictEqual(App.territorios.map(t => t.numero), [30]);
    // A resposta da Ana chega agora: é descartada
    listarAna.resolver({ sucesso: true, versao: "vA", territorios: [{ numero: 7, emMinhaPosse: true, wkt: "" }, { numero: 8, emMinhaPosse: true, wkt: "" }] });
    await esperar(10);
    assert.deepStrictEqual(App.territorios.map(t => t.numero), [30], "lista da Ana não aparece para a Bia");
    assert.strictEqual(banco.get("retrato").usuario.email, "bia@x.test");
    assert.deepStrictEqual(banco.get("retrato").territorios.map(t => t.numero), [30], "nem é salva no retrato da Bia");
  }

  // --- F7: ao sair, as telas da conta anterior (como a auditoria do Admin) são esvaziadas ---
  {
    const amb = criarAmbiente();
    const { App, contexto, respostas } = carregarApp(amb, null);
    const abas = [];
    App.alternarAba = id => abas.push(id);
    const paineis = [criarElemento("tab-admin"), criarElemento("tab-territorios")];
    paineis.forEach(p => p.classList.remove("hidden"));
    contexto.document.querySelectorAll = sel => (sel === ".tab-panel" ? paineis : []);
    const auditoria = contexto.document.getElementById("tbody-admin-auditoria");
    const usuarios = contexto.document.getElementById("tbody-admin-usuarios");
    auditoria.innerHTML = "<tr><td>root@exemplo.test ALTERAR_USUARIO</td></tr>";
    usuarios.innerHTML = "<tr><td>ana@exemplo.test</td></tr>";
    App.usuariosAdmin = [{ email: "ana@exemplo.test" }];
    App.sairParaTelaLogin();
    assert.strictEqual(auditoria.innerHTML, "", "auditoria esvaziada no logout");
    assert.strictEqual(usuarios.innerHTML, "", "lista de usuários esvaziada no logout");
    assert.strictEqual(App.usuariosAdmin.length, 0);
    assert.ok(paineis.every(p => p.classList.contains("hidden")), "nenhuma aba fica visível");
    // Quem entra depois começa na aba de territórios, não na que a conta anterior deixou aberta
    respostas["auth/login"] = () => ({ sucesso: true, sessionToken: "tP", usuario: ANA, expiraEm: amb.agora + 60 * MIN });
    await App.processarCallbackGoogle({ credential: "jwt" });
    await esperar(6);
    assert.strictEqual(abas[0], "tab-territorios");
  }

  // --- F4: marcação feita sem login vai marcada para a fila, e o envio pede confirmação ---
  {
    const amb = criarAmbiente();
    const { App, contexto } = carregarApp(amb, null);
    contexto.Utils.escapeHtml = s => String(s);
    const enviadas = [];
    const chamadasFila = [];
    let itensSemLogin = [{ rota: "quadras/salvar", payload: { numeroTerritorio: 7 }, criadoEm: amb.agora }];
    Object.assign(contexto.FilaEscrita, {
      enviar: async (rota, payload, chave, email, opcoes) => { enviadas.push(opcoes); return { enfileirado: true }; },
      listarSemLogin: async () => itensSemLogin,
      confirmarSemLogin: async () => { chamadasFila.push("confirmar"); itensSemLogin = []; },
      descartarSemLogin: async () => { chamadasFila.push("descartar"); itensSemLogin = []; },
      descarregar: async () => { chamadasFila.push("descarregar"); return { enviados: 0, recusados: 0, restantes: 0, precisaLogin: false }; }
    });
    App.usuarioAtual = ANA;
    App.modoLocal = true;
    App._origemModoLocal = "retrato";
    await App.enviarProgresso("quadras:7", "quadras/salvar", { numeroTerritorio: 7 });
    assert.strictEqual(enviadas[0].semLogin, true, "modo local aberto pelo retrato: marcação sem login");
    App._origemModoLocal = "sessao";
    await App.enviarProgresso("quadras:8", "quadras/salvar", { numeroTerritorio: 8 });
    assert.strictEqual(enviadas[1].semLogin, false, "sessão que venceu com o app aberto: mesma pessoa, sobe normal");

    // Depois do login: pergunta antes de enviar; "Sim, enviar" confirma
    App.modoLocal = false;
    App._origemModoLocal = "";
    const perguntas = [];
    let respostasModal = [true];
    contexto.ModalM3.confirmar = async opcoes => { perguntas.push(opcoes.titulo); return respostasModal.shift(); };
    await App.enviarFilaPendente();
    assert.deepStrictEqual(perguntas, ["Marcações feitas sem login"]);
    assert.deepStrictEqual(chamadasFila, ["confirmar", "descarregar"]);

    // "Não fui eu" + "Descartar"
    itensSemLogin = [{ rota: "quadras/salvar", payload: { numeroTerritorio: 9 }, criadoEm: amb.agora }];
    App._perguntouSemLogin = false;
    chamadasFila.length = 0; perguntas.length = 0; respostasModal = [false, true];
    await App.enviarFilaPendente();
    assert.deepStrictEqual(perguntas, ["Marcações feitas sem login", "Descartar estas marcações?"]);
    assert.deepStrictEqual(chamadasFila, ["descartar", "descarregar"]);

    // "Não fui eu" + "Decidir depois": nada é enviado nem apagado, e não pergunta de novo sozinho
    itensSemLogin = [{ rota: "quadras/salvar", payload: { numeroTerritorio: 9 }, criadoEm: amb.agora }];
    App._perguntouSemLogin = false;
    chamadasFila.length = 0; perguntas.length = 0; respostasModal = [false, false];
    await App.enviarFilaPendente();
    assert.deepStrictEqual(chamadasFila, ["descarregar"]);
    perguntas.length = 0;
    await App.enviarFilaPendente();
    assert.deepStrictEqual(perguntas, [], "não insiste a cada envio automático");
    respostasModal = [true];
    await App.enviarFilaPendente({ manual: true });
    assert.deepStrictEqual(perguntas, ["Marcações feitas sem login"], "o botão Enviar pergunta de novo");
  }
}

(async () => {
  await testarApi();
  await testarFila();
  await testarApp();
  await testarAparelhoCompartilhado();
  console.log("ABRIR SEM INTERNET (SPEC 09 / L5, Q3): TODOS OS TESTES PASSARAM.");
})().catch(erro => { console.error(erro); process.exit(1); });
