/**
 * Cartão compartilhado por link (cartao.html#c=<token>).
 * - territorios/compartilhar: dirigente com o cartão, SUPERVISOR ou ADMIN; publicador alheio não.
 * - publico/cartao: sem login; token assinado (HMAC) com validade; devolve só limite, vizinhos e
 *   prédios (nome/endereço/posição) — nada de dirigente, histórico, interfone ou casas.
 * - Token adulterado, vencido, de território inativo ou após revogarLinksCartao(): recusado.
 */
const fs = require("fs"), vm = require("vm"), path = require("path"), assert = require("assert"), crypto = require("crypto");
const src = fs.readFileSync(process.argv[2] || path.join(__dirname, "..", "backend", "Code.gs"), "utf8");

const DIA = 86400000;
const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const quadrado = (lng, lat) => `POLYGON((${lng} ${lat}, ${lng + 0.004} ${lat}, ${lng + 0.004} ${lat + 0.004}, ${lng} ${lat + 0.004}, ${lng} ${lat}))`;

function criarAmbiente() {
  const relogio = { agora: new Date(2026, 11, 14, 10, 0, 0).getTime() };
  const cacheDados = {};
  const props = {};
  const criarAba = linhas => {
    const dados = linhas.map(l => l.slice());
    return {
      dados,
      getDataRange: () => ({ getValues: () => dados.map(l => l.slice()) }),
      getLastColumn: () => Math.max(...dados.map(l => l.length)),
      getLastRow: () => dados.length,
      appendRow: l => { dados.push(l.slice()); },
      getRange: (lin, col) => ({
        getValue: () => (dados[lin - 1] || [])[col - 1],
        setValue: v => { while (dados[lin - 1].length < col) dados[lin - 1].push(""); dados[lin - 1][col - 1] = v; }
      })
    };
  };
  const abas = {};
  const ss = { getSheetByName: n => abas[n] || null, insertSheet: n => (abas[n] = criarAba([])) };
  const cache = {
    get: k => { const e = cacheDados[k]; return e && e.exp > relogio.agora ? e.v : null; },
    put: (k, v, ttl) => { cacheDados[k] = { v: String(v), exp: relogio.agora + (ttl || 600) * 1000 }; },
    remove: k => { delete cacheDados[k]; },
    getAll: chaves => { const r = {}; for (const k of chaves) { const v = cache.get(k); if (v !== null) r[k] = v; } return r; },
    putAll: (valores, ttl) => { for (const k in valores) cache.put(k, valores[k], ttl); }
  };
  class DataSimulada extends Date {
    constructor(...args) { if (args.length) super(...args); else super(relogio.agora); }
    static now() { return relogio.agora; }
  }
  const ctx = {
    PropertiesService: { getScriptProperties: () => ({ getProperty: k => (k in props ? props[k] : null), setProperty: (k, v) => { props[k] = v; } }) },
    CacheService: { getScriptCache: () => cache },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    Utilities: {
      formatDate: d => iso(d),
      getUuid: () => crypto.randomUUID(),
      computeHmacSha256Signature: (valor, chave) => Array.from(crypto.createHmac("sha256", chave).update(valor).digest()),
      base64EncodeWebSafe: v => Buffer.from(typeof v === "string" ? Buffer.from(v) : Uint8Array.from(v.map(b => b & 255))).toString("base64").replace(/\+/g, "-").replace(/\//g, "_")
    },
    Session: { getScriptTimeZone: () => "America/Sao_Paulo", getEffectiveUser: () => ({ getEmail: () => "root@exemplo.test" }) },
    SpreadsheetApp: { getActiveSpreadsheet: () => ss, flush() {} },
    ContentService: { createTextOutput: t => ({ texto: t, getContent() { return t; }, setMimeType() { return this; } }), MimeType: { JSON: "json" } },
    Logger: { log() {} },
    console: { log() {}, error() {}, warn() {} },
    Date: DataSimulada
  };
  vm.createContext(ctx);
  vm.runInContext(src + `\nthis.__t={rotearRequisicao,revogarLinksCartao};
    this.__sessaoDe = function (email) { validarSessao = function () { return { email: email, nome: "x" }; }; };`, ctx);

  const d = dias => new Date(relogio.agora - dias * DIA);
  abas.BASE = criarAba([
    ["NUM_TER", "DESC_TERRITORIO", "SITUACAO", "wkt_geom"],
    ["01", "Centro", "Urbana", quadrado(-52.670, -26.230)],
    ["02", "Bortot", "Urbana", quadrado(-52.666, -26.230)],     // vizinho do 1
    ["03", "Fraron", "Urbana", quadrado(-52.500, -26.100)]      // longe
  ]);
  abas.DASHBOARD = criarAba([["Num", "a", "b", "c", "Pdf", "d", "Bairro"]]);
  abas.Respostas = criarAba([
    ["Carimbo", "Nome", "Territorio", "Acao", "Data", "Email", "Tipo", "Obs", "Tag"],
    [d(30), "Bruno Lima", "1", "Solicitar", d(30), "bruno@exemplo.test", "Cidade"]   // T1 com o Bruno
  ]);
  abas.Predios = criarAba([
    ["IdPredio", "NumeroTerritorio", "NomeEdificio", "Endereco", "Andares", "Apartamentos", "TipoInterfone", "TagsLogisticas", "ReferenciaComercial", "Latitude", "Longitude", "UltimaDataConclusao", "AptosTrabalhados"],
    ["P1", "1", "Ed. Aurora", "Rua A, 10", 8, 32, "COM_INTERFONE", "EXIGE_CODIGO", "Código 1234", -26.228, -52.668, "", "[]"]
  ]);
  abas.Usuarios = criarAba([
    ["Id", "Nome", "Email", "Perfil", "Status"],
    ["USR-1", "Admin Raiz", "root@exemplo.test", "ADMIN", "ATIVO"],
    ["USR-2", "Ana Souza", "ana@exemplo.test", "PUBLICADOR", "ATIVO"],
    ["USR-3", "Bruno Lima", "bruno@exemplo.test", "PUBLICADOR", "ATIVO"],
    ["USR-4", "Sara Supervisora", "sara@exemplo.test", "SUPERVISOR", "ATIVO"]
  ]);
  const chamar = (email, rota, extra) => {
    ctx.__sessaoDe(email);
    return JSON.parse(ctx.__t.rotearRequisicao("POST", {}, Object.assign({ rota: rota, sessionToken: "s" }, extra || {})).texto);
  };
  // Rota pública: sem sessionToken e com a validação de sessão sempre recusando
  const publico = token => {
    ctx.__sessaoDe(null);
    vm.runInContext("validarSessao = function () { return null; };", ctx);
    return JSON.parse(ctx.__t.rotearRequisicao("POST", {}, { rota: "publico/cartao", token: token }).texto);
  };
  return { t: ctx.__t, abas, chamar, publico, relogio, props };
}

// --- 1. Quem pode gerar o link ---
{
  const a = criarAmbiente();
  const doBruno = a.chamar("bruno@exemplo.test", "territorios/compartilhar", { numeroTerritorio: 1 });
  assert.strictEqual(doBruno.sucesso, true, doBruno.erro);
  assert.match(doBruno.token, /^1\.[0-9a-z]+\.[A-Za-z0-9_-]{22}$/);
  assert.strictEqual(doBruno.dias, 30);
  assert.ok(a.props.SEGREDO_LINK_CARTAO, "segredo criado no primeiro uso");

  assert.strictEqual(a.chamar("ana@exemplo.test", "territorios/compartilhar", { numeroTerritorio: 1 }).codigo, 403, "publicador sem o cartão não compartilha");
  assert.strictEqual(a.chamar("ana@exemplo.test", "territorios/compartilhar", { numeroTerritorio: 2 }).codigo, 403, "nem cartão livre");
  assert.strictEqual(a.chamar("sara@exemplo.test", "territorios/compartilhar", { numeroTerritorio: 2 }).sucesso, true, "supervisor compartilha qualquer um");
  assert.strictEqual(a.chamar("root@exemplo.test", "territorios/compartilhar", { numeroTerritorio: 3 }).sucesso, true, "admin compartilha qualquer um");
  assert.strictEqual(a.chamar("root@exemplo.test", "territorios/compartilhar", { numeroTerritorio: 99 }).codigo, 404);
  assert.strictEqual(a.chamar("root@exemplo.test", "territorios/compartilhar", { numeroTerritorio: "x" }).codigo, 400);
  assert.ok(a.abas.Auditoria.dados.some(l => l.includes("LINK_CARTAO_GERADO")), "geração auditada");
}

// --- 2. Página pública: só o necessário ---
{
  const a = criarAmbiente();
  const { token } = a.chamar("bruno@exemplo.test", "territorios/compartilhar", { numeroTerritorio: 1 });
  const r = a.publico(token);
  assert.strictEqual(r.sucesso, true, r.erro);
  assert.strictEqual(r.cartao.numero, 1);
  assert.strictEqual(r.cartao.bairro, "Centro");
  assert.ok(r.cartao.wkt.startsWith("POLYGON"));
  assert.deepStrictEqual(r.cartao.predios, [{ nomeEdificio: "Ed. Aurora", endereco: "Rua A, 10", latitude: -26.228, longitude: -52.668 }]);
  assert.deepStrictEqual(r.vizinhos.map(v => v.numero), [2], "só vizinhos próximos");
  const texto = JSON.stringify(r);
  for (const proibido of ["Bruno", "bruno@", "1234", "EXIGE_CODIGO", "COM_INTERFONE", "ciclos", "dirigente", "pontosRurais"]) {
    assert.ok(!texto.includes(proibido), "resposta pública não traz " + proibido);
  }
}

// --- 3. Tokens recusados ---
{
  const a = criarAmbiente();
  const { token } = a.chamar("bruno@exemplo.test", "territorios/compartilhar", { numeroTerritorio: 1 });
  const [num, exp, sig] = token.split(".");
  assert.strictEqual(a.publico("").codigo, 403);
  assert.strictEqual(a.publico(`2.${exp}.${sig}`).codigo, 403, "trocar o número invalida a assinatura");
  assert.strictEqual(a.publico(`${num}.${(parseInt(exp, 36) + 86400).toString(36)}.${sig}`).codigo, 403, "esticar a validade invalida a assinatura");
  assert.strictEqual(a.publico(`${num}.${exp}.${sig.slice(0, 21)}${sig.endsWith("A") ? "B" : "A"}`).codigo, 403, "assinatura alterada");

  a.relogio.agora += 31 * DIA;
  assert.strictEqual(a.publico(token).codigo, 403, "vencido depois de 30 dias");
}
{
  const a = criarAmbiente();
  const { token } = a.chamar("bruno@exemplo.test", "territorios/compartilhar", { numeroTerritorio: 1 });
  a.t.revogarLinksCartao();
  assert.strictEqual(a.publico(token).codigo, 403, "revogarLinksCartao invalida os links antigos");
  const novo = a.chamar("bruno@exemplo.test", "territorios/compartilhar", { numeroTerritorio: 1 }).token;
  assert.strictEqual(a.publico(novo).sucesso, true, "links novos funcionam");
}
{
  const a = criarAmbiente();
  const { token } = a.chamar("sara@exemplo.test", "territorios/compartilhar", { numeroTerritorio: 2 });
  assert.strictEqual(a.chamar("root@exemplo.test", "admin/territorios/inativar", { numeroTerritorio: 2, motivo: "FUSAO" }).sucesso, true);
  assert.strictEqual(a.publico(token).codigo, 404, "território inativado: link para de funcionar");
  assert.strictEqual(a.chamar("root@exemplo.test", "territorios/compartilhar", { numeroTerritorio: 2 }).codigo, 404, "inativo não gera link");
}

// --- 4. Limite de acessos por minuto ---
{
  const a = criarAmbiente();
  const { token } = a.chamar("bruno@exemplo.test", "territorios/compartilhar", { numeroTerritorio: 1 });
  let ultimo;
  for (let i = 0; i < 121; i++) ultimo = a.publico(token);
  assert.strictEqual(ultimo.codigo, 429, "121ª abertura no mesmo minuto é recusada");
}

console.log("compartilhar-cartao: ok");
