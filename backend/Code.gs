/**
 * ============================================================================
 * SISTEMA DE GESTÃO DE TERRITÓRIOS — BACKEND API REST (PLANO TÉCNICO v2)
 * ============================================================================
 * Camadas de Segurança Implementadas:
 * 1. Identidade: Validação criptográfica de ID Token (Google Identity) via endpoint tokeninfo do Google.
 * 2. Autorização: Consulta estrita à aba 'Usuarios' (Whitelist + Status ATIVO).
 * 3. Sessão: Tokens de sessão de curta duração via CacheService (expiração, renovação e revogação).
 * 4. RBAC no Backend: Separação rígida entre PUBLICADOR e ADMIN por rota.
 * 5. Concorrência: LockService.getScriptLock() em todas as transações de escrita.
 * 6. Dados Completos: Cruzamento entre abas 'BASE', 'DASHBOARD' e 'Respostas' (todos os 94 territórios + WKT).
 * 7. Auditoria: Registro detalhado na aba 'Auditoria' com timestamp, usuário, ação, território, status e origem.
 */

const CONFIG = {
  get ID_PASTA_MAPAS() {
    return PropertiesService.getScriptProperties().getProperty("ID_PASTA_MAPAS") || "1CPC5pwlLp4o_Bkws2nTUOpCP_wb0YxIG";
  },
  get ADMIN_ROOT_EMAIL() {
    return PropertiesService.getScriptProperties().getProperty("ADMIN_ROOT_EMAIL") || Session.getEffectiveUser().getEmail();
  },
  SESSION_TTL_SECONDS: 3600,        // Sessão FIXA de 1 hora (não desliza com a atividade)
  SESSION_REFRESH_JANELA_SECONDS: 900, // Renovação só é aceita nos últimos 15 min da sessão
  SESSION_GRACE_SECONDS: 60,        // Token antigo continua válido 60 s após a renovação (requisições em voo)
  SESSION_MAX_AGE_SECONDS: 43200,   // Cadeia de renovações limitada a 12 h desde o login com Google
  DIAS_RECENTE: 120,                // Janela de quarentena após devolução
  LIMITE_FILA: 5,                   // Regra da Fila Top 5 (validada também no servidor)
  LOGIN_LIMITE_POR_MINUTO: 60,      // Teto global (tokens inválidos sem e-mail identificável)
  LOGIN_FALHAS_MAX: 5,              // Falhas por e-mail antes de entrar na Blacklist
  LOGIN_FALHAS_JANELA_SECONDS: 21600, // Janela de contagem das falhas (6 h, máximo do CacheService)
  DIAG_FALHAS_MAX_10MIN: 5,         // Chaves de diagnóstico inválidas antes do bloqueio temporário
  GOOGLE_CLIENT_ID: "917012478113-2nq9p3io8j8cao95gscamjh0jqrp6u4p.apps.googleusercontent.com",
  GOOGLE_ISSUERS: ["accounts.google.com", "https://accounts.google.com"],
  // Abas nunca expostas pela rota de diagnóstico (PII de usuários e trilha de auditoria)
  ABAS_BLOQUEADAS_DIAGNOSTICO: ["Usuarios", "Auditoria", "Blacklist"]
};

/**
 * Lê uma ScriptProperty opcional (configurações operacionais sem alterar código).
 */
function lerPropriedade(chave, padrao) {
  try {
    const v = PropertiesService.getScriptProperties().getProperty(chave);
    return v === null || v === undefined || v === "" ? padrao : v;
  } catch (e) {
    return padrao;
  }
}

/**
 * ============================================================================
 * SANITIZAÇÃO DE ESCRITA NA PLANILHA (Prevenção de Formula/CSV Injection)
 * ============================================================================
 * Qualquer texto iniciado por = + - @ TAB ou CR seria interpretado como fórmula
 * pelo Google Sheets. O prefixo ' força o armazenamento como texto puro (o
 * apóstrofo não aparece na célula nem retorna em getValues()).
 */
/**
 * Configuração entregue ao frontend SOMENTE depois do login (nunca em rota pública).
 * chaveEsri: chave de API de mapas-base da Esri (ScriptProperty ESRI_API_KEY). Fica fora do
 * repositório e do site público; é restrita por site e só tem o privilégio de mapas-base.
 */
function configClienteAutenticado() {
  return {
    chaveEsri: String(lerPropriedade("ESRI_API_KEY", "") || "").trim()
  };
}

function sanitizarCelula(valor, tamanhoMax) {
  if (valor === null || valor === undefined) return "";
  if (typeof valor !== "string") return valor; // Date, number e boolean são seguros
  let s = valor.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "");
  const max = tamanhoMax || 1000;
  if (s.length > max) s = s.slice(0, max);
  if (/^[=+\-@\t\r\n]/.test(s)) s = "'" + s;
  return s;
}

function sanitizarLinha(valores, tamanhoMax) {
  return valores.map(v => sanitizarCelula(v, tamanhoMax));
}

/**
 * Rate limit simples por janela fixa usando CacheService.
 * Retorna true se a operação ainda está dentro do limite.
 */
function consumirCota(chave, limite, janelaSegundos) {
  try {
    const cache = CacheService.getScriptCache();
    const janela = Math.floor(Date.now() / (janelaSegundos * 1000));
    const k = "RL_" + chave + "_" + janela;
    const atual = Number(cache.get(k) || 0);
    if (atual >= limite) return false;
    cache.put(k, String(atual + 1), janelaSegundos + 5);
    return true;
  } catch (e) {
    return true; // Falha do cache não deve derrubar o login
  }
}

/**
 * Grava auditoria no máximo 1 vez por janela para a mesma chave
 * (evita que tentativas anônimas em massa inchem a aba Auditoria).
 */
function registrarAuditoriaLimitada(chaveDedupe, janelaSegundos, acao, nome, email, territorio, resultado, detalhes) {
  try {
    const cache = CacheService.getScriptCache();
    const k = "AUDDEDUP_" + Utilities.base64EncodeWebSafe(String(chaveDedupe)).slice(0, 200);
    if (cache.get(k)) return;
    cache.put(k, "1", janelaSegundos);
  } catch (e) {}
  registrarAuditoria(acao, nome, email, territorio, resultado, detalhes);
}

/**
 * ============================================================================
 * BLACKLIST DE LOGIN (aba 'Blacklist')
 * ============================================================================
 * Após CONFIG.LOGIN_FALHAS_MAX tentativas inválidas do mesmo e-mail, ele é
 * bloqueado de forma persistente. Para liberar: o ADMIN cadastra/salva o usuário
 * pelo painel (libera automaticamente) ou muda o Status da linha para LIBERADO.
 */
const CABECALHO_BLACKLIST = ["Email", "Motivo", "Tentativas", "BloqueadoEm", "UltimaTentativa", "Status", "LiberadoPor"];

function obterAbaBlacklist() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName("Blacklist");
  if (!sheet) {
    sheet = ss.insertSheet("Blacklist");
    sheet.appendRow(CABECALHO_BLACKLIST);
  }
  return sheet;
}

function carregarEmailsBloqueados() {
  const cache = CacheService.getScriptCache();
  const raw = cache.get("BLACKLIST_V1");
  if (raw) {
    try { return new Set(JSON.parse(raw)); } catch (e) {}
  }
  const sheet = obterAbaBlacklist();
  const dados = sheet.getDataRange().getValues();
  const lista = [];
  for (let i = 1; i < dados.length; i++) {
    const email = String(dados[i][0] || "").toLowerCase().trim();
    const status = String(dados[i][5] || "BLOQUEADO").toUpperCase().trim();
    if (email && status === "BLOQUEADO") lista.push(email);
  }
  try { cache.put("BLACKLIST_V1", JSON.stringify(lista), 300); } catch (e) {}
  return new Set(lista);
}

function emailEstaBloqueado(email) {
  if (!email) return false;
  return carregarEmailsBloqueados().has(String(email).toLowerCase().trim());
}

/**
 * Conta uma falha de login para o e-mail. Na 5ª falha o e-mail entra na Blacklist.
 * Retorna true se o e-mail acabou de ser bloqueado.
 */
function registrarFalhaLogin(email, motivo) {
  const emailLimpo = String(email || "").toLowerCase().trim();
  if (!emailLimpo) return false;

  const cache = CacheService.getScriptCache();
  const k = "LOGINFAIL_" + Utilities.base64EncodeWebSafe(emailLimpo);
  const tentativas = Number(cache.get(k) || 0) + 1;
  cache.put(k, String(tentativas), CONFIG.LOGIN_FALHAS_JANELA_SECONDS);

  if (tentativas < CONFIG.LOGIN_FALHAS_MAX) {
    registrarAuditoria("LOGIN", "-", emailLimpo, "-", "NEGADO", `${motivo} (tentativa ${tentativas}/${CONFIG.LOGIN_FALHAS_MAX})`);
    return false;
  }

  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
    if (!emailEstaBloqueado(emailLimpo)) {
      const agora = new Date();
      obterAbaBlacklist().appendRow(sanitizarLinha([emailLimpo, motivo, tentativas, agora, agora, "BLOQUEADO", ""], 254));
      cache.remove("BLACKLIST_V1");
      registrarAuditoria("BLACKLIST_ADICIONADO", "-", emailLimpo, "-", "BLOQUEADO", `${tentativas} tentativas inválidas. Último motivo: ${motivo}`);
    }
  } catch (e) {
    Logger.log("Falha ao gravar blacklist: " + e.message);
  } finally {
    try { lock.releaseLock(); } catch (e) {}
  }
  return true;
}

function limparFalhasLogin(email) {
  try {
    CacheService.getScriptCache().remove("LOGINFAIL_" + Utilities.base64EncodeWebSafe(String(email || "").toLowerCase().trim()));
  } catch (e) {}
}

/**
 * Libera um e-mail da Blacklist (chamado quando o ADMIN cadastra/salva o usuário).
 * Retorna true se havia bloqueio ativo.
 */
function liberarEmailBlacklist(email, liberadoPor) {
  const emailLimpo = String(email || "").toLowerCase().trim();
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName("Blacklist");
  if (!sheet || !emailLimpo) return false;
  const dados = sheet.getDataRange().getValues();
  let liberou = false;
  for (let i = 1; i < dados.length; i++) {
    const e = String(dados[i][0] || "").toLowerCase().trim();
    const status = String(dados[i][5] || "").toUpperCase().trim();
    if (e === emailLimpo && status === "BLOQUEADO") {
      sheet.getRange(i + 1, 6, 1, 2).setValues([["LIBERADO", sanitizarCelula(liberadoPor || "", 254)]]);
      liberou = true;
    }
  }
  if (liberou) {
    CacheService.getScriptCache().remove("BLACKLIST_V1");
    limparFalhasLogin(emailLimpo);
  }
  return liberou;
}

/**
 * Comparação de strings em tempo constante (evita timing attack na chave de diagnóstico).
 */
function compararSeguro(a, b) {
  const sa = String(a || "");
  const sb = String(b || "");
  let diff = sa.length ^ sb.length;
  const n = Math.max(sa.length, sb.length);
  for (let i = 0; i < n; i++) {
    diff |= (sa.charCodeAt(i) || 0) ^ (sb.charCodeAt(i) || 0);
  }
  return diff === 0;
}

/**
 * Remove campos internos antes de devolver o usuário ao cliente.
 */
function usuarioPublico(usuario) {
  if (!usuario) return null;
  return {
    id: usuario.id,
    nome: usuario.nome,
    email: usuario.email,
    perfil: usuario.perfil,
    status: usuario.status,
    permissoes: permissoesDoUsuario(usuario)
  };
}

/**
 * Roteador HTTP GET: desativado. Toda a API usa POST (o token de sessão nunca
 * deve trafegar em query string, onde fica registrado em logs e histórico).
 */
function doGet(e) {
  return erroMetodoNaoPermitido();
}

/**
 * Roteador HTTP POST (Autenticação, Sessão e Escrita Transacional)
 * Nota: Aceita text/plain com JSON para evitar bloqueio de preflight CORS no navegador ao chamar Apps Script.
 */
function doPost(e) {
  let body = {};
  try {
    if (e && e.postData && e.postData.contents) {
      body = JSON.parse(e.postData.contents);
    }
  } catch (err) {
    return respostaJson({ sucesso: false, codigo: 400, erro: "Payload JSON malformado." });
  }
  return rotearRequisicao("POST", e.parameter || {}, body);
}

/**
 * Middleware Central: authenticate() -> authorize() -> validate() -> execute() -> audit()
 */
function rotearRequisicao(metodo, queryParams, body) {
  const payload = metodo === "POST" ? body : queryParams;
  iniciarMedicao(String((payload && (payload.rota || payload.acao)) || "").trim());
  try {
    return rotearRequisicaoInterna(metodo, payload);
  } finally {
    registrarMedicaoRequisicao();
  }
}

/**
 * ============================================================================
 * MEDIÇÃO (Spec 08, fase 0) — só log, nenhuma mudança de comportamento
 * ============================================================================
 * Uma linha JSON por requisição no log de execuções do Apps Script:
 *   { medicao: "requisicao", rota, ms, etapas: { usuarios, esperaLock, dentroLock, base, prog, auditoria }, fontes, ... }
 * etapas = milissegundos acumulados; fontes.base/prog = "cache" | "planilha" | "fresco" (uma entrada por leitura).
 * Cada execução do Apps Script atende uma única requisição, então o estado global é por requisição.
 */
let MEDICAO_REQ = null;

function iniciarMedicao(rota) {
  MEDICAO_REQ = { rota: rota, inicio: Date.now(), etapas: {}, fontes: {}, flags: {} };
}

function medirEtapa(nome, ms) {
  if (!MEDICAO_REQ) return;
  MEDICAO_REQ.etapas[nome] = (MEDICAO_REQ.etapas[nome] || 0) + Math.max(0, ms);
}

function medirFonte(grupo, fonte) {
  if (!MEDICAO_REQ) return;
  (MEDICAO_REQ.fontes[grupo] = MEDICAO_REQ.fontes[grupo] || []).push(fonte);
}

function medirFlag(nome) {
  if (MEDICAO_REQ) MEDICAO_REQ.flags[nome] = true;
}

function registrarMedicaoRequisicao() {
  try {
    if (!MEDICAO_REQ) return;
    const linha = { medicao: "requisicao", rota: MEDICAO_REQ.rota, ms: Date.now() - MEDICAO_REQ.inicio, etapas: MEDICAO_REQ.etapas };
    if (Object.keys(MEDICAO_REQ.fontes).length) linha.fontes = MEDICAO_REQ.fontes;
    for (const flag in MEDICAO_REQ.flags) linha[flag] = true;
    console.log(JSON.stringify(linha));
  } catch (e) {
    // Medição nunca pode derrubar a requisição
  } finally {
    MEDICAO_REQ = null;
  }
}

function rotearRequisicaoInterna(metodo, payload) {
  const rota = String(payload.rota || payload.acao || "").trim();

  try {
    // Rota Pública de Autenticação Inicial (Exige Google ID Token real)
    if (metodo === "POST" && rota === "auth/login") {
      return autenticarGoogleIdentity(payload.idToken);
    }

    // Rota Segura de Inspeção/Diagnóstico da Planilha via Chave Criptográfica (PropertiesService)
    if (metodo === "POST" && rota === "dev/inspecionar-planilha") {
      return processarInspecaoSeguraPlanilha(payload);
    }

    // Rota Pública: cartão compartilhado por link assinado (sem login; ver responderCartaoPublico)
    if (metodo === "POST" && rota === "publico/cartao") {
      return responderCartaoPublico(payload);
    }

    // 1. AUTENTICAÇÃO E VALIDAÇÃO DE SESSÃO
    const tokenSessao = String(payload.sessionToken || "").trim();
    const sessao = validarSessao(tokenSessao);
    if (!sessao) {
      return respostaJson({
        sucesso: false,
        codigo: 401,
        erro: "Sessão inválida ou expirada. Faça login novamente com sua conta Google."
      });
    }

    // Rota de Logout (Revoga imediatamente a sessão no servidor)
    if (metodo === "POST" && rota === "auth/logout") {
      revogarSessao(tokenSessao, sessao.email);
      return respostaJson({ sucesso: true, mensagem: "Sessão encerrada com segurança." });
    }

    // 2. AUTORIZAÇÃO EM TEMPO REAL (Revalida status ATIVO e Perfil na aba Usuarios)
    const inicioUsuarios = Date.now();
    const usuario = buscarUsuarioAutorizado(sessao.email);
    medirEtapa("usuarios", Date.now() - inicioUsuarios);
    if (!usuario || usuario.status !== "ATIVO") {
      revogarSessao(tokenSessao, sessao.email);
      registrarAuditoria("ACESSO_REVOGADO", sessao.nome, sessao.email, "-", "NEGADO", "Usuário inativado ou removido da whitelist");
      return respostaJson({
        sucesso: false,
        codigo: 403,
        erro: "Acesso restrito. Seu usuário não possui autorização ativa para utilizar este sistema."
      });
    }

    // 3. ROTEAMENTO POR DOMÍNIO + RBAC
    switch (rota) {
      // --- DOMÍNIO: AUTH ---
      case "auth/me":
        return respostaJson({ sucesso: true, usuario: usuarioPublico(usuario), expiraEm: sessao.expiraEm });

      case "auth/refresh":
        if (metodo !== "POST") return erroMetodoNaoPermitido();
        if (sessao.substituida) {
          // Token já trocado por outro: impede bifurcação de sessões a partir do mesmo token
          return respostaJson({ sucesso: false, codigo: 401, erro: "Sessão já renovada em outra requisição. Faça login novamente." });
        }
        return renovarSessao(tokenSessao, sessao, usuario);

      // --- DOMÍNIO: TERRITÓRIOS (PUBLICADOR + ADMIN) ---
      case "territorios/listar":
        return responderListagemTerritorios(usuario, payload);

      case "territorios/compartilhar":
        if (metodo !== "POST") return erroMetodoNaoPermitido();
        return gerarLinkCartaoCompartilhado(usuario, payload);

      case "territorios/solicitar":
        if (metodo !== "POST") return erroMetodoNaoPermitido();
        return executarComLock(() => solicitarTerritorioTransacional(usuario, payload));

      case "territorios/devolver":
        if (metodo !== "POST") return erroMetodoNaoPermitido();
        return executarComLock(() => devolverTerritorioTransacional(usuario, payload));

      case "predios/marcar-trabalhado":
        if (metodo !== "POST") return erroMetodoNaoPermitido();
        return executarComLock(() => alternarPredioTrabalhadoTransacional(usuario, payload), ["PROG"]);

      case "predios/marcar-apartamentos":
        if (metodo !== "POST") return erroMetodoNaoPermitido();
        return executarComLock(() => marcarApartamentosTransacional(usuario, payload), ["PROG"]);

      case "quadras/salvar":
        if (metodo !== "POST") return erroMetodoNaoPermitido();
        return executarComLock(() => salvarQuadrasTrabalhadasTransacional(usuario, payload), ["PROG"]);

      case "pontos/marcar-visitado":
        if (metodo !== "POST") return erroMetodoNaoPermitido();
        return executarComLock(() => marcarPontoVisitadoTransacional(usuario, payload), ["PROG"]);

      // Sugestão de cadastro (andares × aptos por andar) por quem está com o cartão; ADMIN aplica direto
      case "predios/sugerir-cadastro":
        if (metodo !== "POST") return erroMetodoNaoPermitido();
        return executarComLock(() => sugerirCadastroPredioTransacional(usuario, payload), ["PROG"]);

      // --- DOMÍNIO: MOVIMENTAÇÕES E RELATÓRIOS ---
      case "movimentacoes/minhas":
        return respostaJson({
          sucesso: true,
          historico: listarHistoricoMovimentacoes(usuario, false)
        });

      case "relatorios/ano-servico":
        exigirPermissao(usuario, "gestao.visualizar", rota);
        return respostaJson({
          sucesso: true,
          relatorio: gerarDadosRelatorioAnoServico(usuario, payload.anoInicio)
        });

      // --- DOMÍNIO: ADMINISTRAÇÃO (EXCLUSIVO ADMIN) ---
      case "admin/dashboard":
      case "gestao/dashboard":
        exigirPermissao(usuario, "gestao.visualizar", rota);
        return respostaJson({
          sucesso: true,
          resumo: obterIndicadoresAdmin(usuario),
          historicoRecente: projetarHistoricoParaPerfil(usuario, listarHistoricoMovimentacoes(usuario, true).slice(0, 100))
        });

      case "admin/usuarios/listar":
        exigirPermissao(usuario, "usuarios.gerenciar", rota);
        return respostaJson({
          sucesso: true,
          usuarios: listarTodosUsuariosAdmin()
        });

      case "admin/usuarios/salvar":
        if (metodo !== "POST") return erroMetodoNaoPermitido();
        exigirPermissao(usuario, "usuarios.gerenciar", rota);
        return executarComLock(() => salvarOuAlterarUsuarioAdmin(usuario, payload.dadosUsuario), []);

      // Designação direta de um cartão a um dirigente (fora da fila), com data de início informada
      case "admin/territorios/designar":
        if (metodo !== "POST") return erroMetodoNaoPermitido();
        exigirPermissao(usuario, "territorios.designar", rota);
        return executarComLock(() => designarTerritorioAdminTransacional(usuario, payload));

      // Troca o dirigente de um cartão em campo, mantendo a data de início do trabalho
      case "admin/territorios/transferir":
        if (metodo !== "POST") return erroMetodoNaoPermitido();
        exigirPermissao(usuario, "territorios.designar", rota);
        return executarComLock(() => transferirTerritorioAdminTransacional(usuario, payload));

      // Spec 03: inativar / reativar território (histórico na aba TerritoriosHistorico)
      case "admin/territorios/inativar":
        if (metodo !== "POST") return erroMetodoNaoPermitido();
        exigirPermissao(usuario, "territorios.inativar", rota);
        return executarComLock(() => inativarTerritorioTransacional(usuario, payload));

      case "admin/territorios/reativar":
        if (metodo !== "POST") return erroMetodoNaoPermitido();
        exigirPermissao(usuario, "territorios.inativar", rota);
        return executarComLock(() => reativarTerritorioTransacional(usuario, payload));

      case "admin/pontos/importar":
        if (metodo !== "POST") return erroMetodoNaoPermitido();
        exigirPermissao(usuario, "pontos.importar", rota);
        return executarComLock(() => importarPontosRuraisAdmin(usuario, payload), ["PROG"]);

      case "admin/predios/revisoes":
        exigirPermissao(usuario, "predios.revisar", rota);
        return respostaJson(Object.assign({ sucesso: true }, listarRevisoesPrediosAdmin(30)));

      case "admin/predios/revisar":
        if (metodo !== "POST") return erroMetodoNaoPermitido();
        exigirPermissao(usuario, "predios.revisar", rota);
        return executarComLock(() => revisarCadastroPredioTransacional(usuario, payload), ["PROG"]);

      case "admin/auditoria":
        exigirPermissao(usuario, "auditoria.territorios", rota);
        return respostaJson({
          sucesso: true,
          logs: listarAuditoriaAdmin(150, !temPermissao(usuario, "auditoria.completa"))
        });

      case "admin/lembretes/disparar":
        if (metodo !== "POST") return erroMetodoNaoPermitido();
        exigirPermissao(usuario, "lembretes.disparar", rota);
        const relatorio = dispararLembretesPorEmail(usuario);
        return respostaJson({
          sucesso: true,
          mensagem: `Processamento concluído: ${relatorio.enviados} e-mail(s) enviado(s).`,
          relatorio: relatorio
        });

      default:
        return respostaJson({ sucesso: false, codigo: 404, erro: `Rota '${rota}' não encontrada na API.` });
    }

  } catch (err) {
    if (err.message === "FORBIDDEN_ADMIN") {
      return respostaJson({ sucesso: false, codigo: 403, erro: "403 Forbidden — Operação exclusiva para perfil ADMIN." });
    }
    if (String(err.message || "").indexOf("FORBIDDEN:") === 0) {
      return respostaJson({ sucesso: false, codigo: 403, erro: "Seu perfil não tem permissão para esta operação." });
    }
    Logger.log("Erro na API: " + err.stack);
    medirFlag("erro500");
    return respostaJson({ sucesso: false, codigo: 500, erro: "Erro interno ao processar a solicitação." });
  }
}

/**
 * ============================================================================
 * CAMADA 1, 2 e 3: IDENTIDADE GOOGLE, WHITELIST E SESSÃO (CacheService)
 * ============================================================================
 */
/**
 * ----------------------------------------------------------------------------
 * Verificação LOCAL do ID Token do Google (RS256)
 * ----------------------------------------------------------------------------
 * As chaves públicas do Google (JWKS) ficam em cache; cada login confere a assinatura aqui, sem
 * chamar o tokeninfo. Assim um token forjado não gasta a quota diária de UrlFetch da conta nem
 * ocupa o teto global de logins (que derrubaria o login de todos).
 */
const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_JWKS_CACHE = "GOOGLE_JWKS_V1";
const GOOGLE_JWKS_CACHE_SEGUNDOS = 21600;   // 6 h (máximo do CacheService); o Google gira as chaves com antecedência
const GOOGLE_JWKS_RECARGA_MIN_SEGUNDOS = 300; // kid desconhecido busca de novo no máximo a cada 5 min
// Prefixo DER do DigestInfo de SHA-256 (PKCS#1 v1.5, RFC 8017 §9.2)
const DIGESTINFO_SHA256_HEX = "3031300d060960864801650304020105000420";

function verificacaoLocalDisponivel() {
  return typeof BigInt === "function";
}

function base64UrlBytesComSinal(segmento) {
  let s = String(segmento || "");
  while (s.length % 4) s += "=";
  return Utilities.base64DecodeWebSafe(s); // Byte[] do Java: valores de -128 a 127
}

function base64UrlParaBytes(segmento) {
  return base64UrlBytesComSinal(segmento).map(b => b & 0xff);
}

function bytesParaHex(bytes) {
  let hex = "";
  for (let i = 0; i < bytes.length; i++) hex += ((bytes[i] & 0xff) + 0x100).toString(16).slice(1);
  return hex;
}

function base64UrlParaJson(segmento) {
  // newBlob recebe os bytes como o Java os entrega (com sinal); nomes acentuados chegam inteiros
  return JSON.parse(Utilities.newBlob(base64UrlBytesComSinal(segmento)).getDataAsString("UTF-8"));
}

function potenciaModular(base, expoente, modulo) {
  let resultado = BigInt(1);
  let b = base % modulo;
  let e = expoente;
  const zero = BigInt(0), um = BigInt(1), dois = BigInt(2);
  while (e > zero) {
    if (e % dois === um) resultado = (resultado * b) % modulo;
    e = e / dois;
    b = (b * b) % modulo;
  }
  return resultado;
}

/**
 * Confere uma assinatura RS256 (RSASSA-PKCS1-v1_5 com SHA-256) com a chave { n, e } em base64url.
 * Compara a codificação EMSA inteira (não interpreta a estrutura), como recomenda a RFC 8017.
 */
function assinaturaRs256Valida(entradaAssinada, assinaturaB64Url, chave) {
  const nBytes = base64UrlParaBytes(chave.n);
  while (nBytes.length && nBytes[0] === 0) nBytes.shift();
  const k = nBytes.length;
  if (k < 256) return false; // chave RSA menor que 2048 bits não é aceita
  const sigBytes = base64UrlParaBytes(assinaturaB64Url);
  if (sigBytes.length !== k) return false;

  const n = BigInt("0x" + bytesParaHex(nBytes));
  const e = BigInt("0x" + bytesParaHex(base64UrlParaBytes(chave.e)));
  const s = BigInt("0x" + bytesParaHex(sigBytes));
  if (s >= n) return false;

  let emHex = potenciaModular(s, e, n).toString(16);
  while (emHex.length < k * 2) emHex = "0" + emHex;

  const hash = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, entradaAssinada, Utilities.Charset.UTF_8);
  const t = DIGESTINFO_SHA256_HEX + bytesParaHex(hash);
  const preenchimento = k * 2 - 6 - t.length; // 00 01 FF..FF 00 || T
  if (preenchimento < 16) return false;
  const esperado = "0001" + "f".repeat(preenchimento) + "00" + t;
  return emHex === esperado;
}

/** Chaves públicas do Google por kid. recarregar: busca de novo (respeitando o intervalo mínimo). */
function obterChavesGoogle(recarregar) {
  const cache = CacheService.getScriptCache();
  if (!recarregar) {
    const salvo = cache.get(GOOGLE_JWKS_CACHE);
    if (salvo) {
      try { return JSON.parse(salvo); } catch (e) {}
    }
  }
  if (cache.get(GOOGLE_JWKS_CACHE + "_RECARGA")) {
    // Já buscou há pouco: nem um kid inventado nem o cache vazio forçam nova busca
    if (recarregar) return null;
    const reserva = lerPropriedade("GOOGLE_JWKS_RESERVA", "");
    if (!reserva) throw new Error("JWKS_INDISPONIVEL");
    return JSON.parse(reserva);
  }
  cache.put(GOOGLE_JWKS_CACHE + "_RECARGA", "1", GOOGLE_JWKS_RECARGA_MIN_SEGUNDOS);
  const resp = UrlFetchApp.fetch(GOOGLE_JWKS_URL, { muteHttpExceptions: true });
  if (resp.getResponseCode() !== 200) throw new Error("JWKS_INDISPONIVEL");
  const jwks = JSON.parse(resp.getContentText());
  const chaves = {};
  (jwks.keys || []).forEach(c => {
    if (c && c.kty === "RSA" && c.kid && c.n && c.e && (!c.alg || c.alg === "RS256")) chaves[c.kid] = { n: c.n, e: c.e };
  });
  if (!Object.keys(chaves).length) throw new Error("JWKS_INDISPONIVEL");
  const texto = JSON.stringify(chaves);
  cache.put(GOOGLE_JWKS_CACHE, texto, GOOGLE_JWKS_CACHE_SEGUNDOS);
  try { PropertiesService.getScriptProperties().setProperty("GOOGLE_JWKS_RESERVA", texto); } catch (e) {}
  return chaves;
}

/**
 * { ok: true, payload } se o token tem assinatura válida de uma chave do Google;
 * { ok: false } se não tem; { ok: false, indisponivel: true } se as chaves não puderam ser obtidas.
 */
function verificarIdTokenGoogleLocal(idToken) {
  const partes = String(idToken || "").split(".");
  if (partes.length !== 3) return { ok: false };
  let cabecalho, payload;
  try {
    cabecalho = base64UrlParaJson(partes[0]);
    payload = base64UrlParaJson(partes[1]);
  } catch (e) {
    return { ok: false };
  }
  if (!cabecalho || cabecalho.alg !== "RS256" || typeof cabecalho.kid !== "string" || !cabecalho.kid) return { ok: false };
  if (!payload || typeof payload !== "object") return { ok: false };

  let chave;
  try {
    let chaves = obterChavesGoogle(false);
    chave = chaves && chaves[cabecalho.kid];
    if (!chave) {
      chaves = obterChavesGoogle(true);
      chave = chaves && chaves[cabecalho.kid];
    }
  } catch (e) {
    return { ok: false, indisponivel: true };
  }
  if (!chave) return { ok: false };

  try {
    if (!assinaturaRs256Valida(partes[0] + "." + partes[1], partes[2], chave)) return { ok: false };
  } catch (e) {
    return { ok: false };
  }
  return { ok: true, payload: payload };
}

function autenticarGoogleIdentity(idToken) {
  if (!idToken) {
    return respostaJson({ sucesso: false, codigo: 401, erro: "Token de identidade do Google ausente." });
  }

  // Validação estrutural barata ANTES de gastar quota de UrlFetch (JWT = 3 segmentos base64url)
  const tokenStr = String(idToken);
  if (tokenStr.length > 4096 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(tokenStr)) {
    return respostaJson({ sucesso: false, codigo: 401, erro: "Credencial do Google inválida ou expirada." });
  }

  const respostaCredencialInvalida = () =>
    respostaJson({ sucesso: false, codigo: 401, erro: "Credencial do Google inválida ou expirada." });
  const respostaMuitasTentativas = () =>
    respostaJson({ sucesso: false, codigo: 429, erro: "Muitas tentativas de login no momento. Aguarde um minuto e tente novamente." });

  let tokenInfo;
  if (verificacaoLocalDisponivel()) {
    // Assinatura RS256 conferida aqui, com as chaves públicas do Google em cache: um token forjado
    // é recusado sem gastar UrlFetch e sem ocupar o limite global de logins.
    const verificacao = verificarIdTokenGoogleLocal(tokenStr);
    if (verificacao.indisponivel) {
      return respostaJson({ sucesso: false, codigo: 503, erro: "Falha ao contatar serviço de identidade do Google." });
    }
    if (!verificacao.ok) {
      registrarAuditoriaLimitada("LOGIN_TOKEN_INVALIDO", 300, "LOGIN_TOKEN_INVALIDO", "Desconhecido", "-", "-", "ERRO", "ID Token com assinatura inválida (registro agregado a cada 5 min)");
      return respostaCredencialInvalida();
    }
    tokenInfo = verificacao.payload;
    // Só tokens legítimos do Google chegam aqui: o teto global protege a planilha e a execução
    if (!consumirCota("LOGIN_GLOBAL", CONFIG.LOGIN_LIMITE_POR_MINUTO, 60)) return respostaMuitasTentativas();
  } else {
    // Ambiente sem BigInt (não esperado no V8): valida no servidor OAuth2 do Google, como antes
    if (!consumirCota("LOGIN_GLOBAL", CONFIG.LOGIN_LIMITE_POR_MINUTO, 60)) return respostaMuitasTentativas();
    const urlVerificacao = "https://oauth2.googleapis.com/tokeninfo?id_token=" + encodeURIComponent(idToken);
    let resp;
    try {
      resp = UrlFetchApp.fetch(urlVerificacao, { muteHttpExceptions: true });
    } catch (e) {
      return respostaJson({ sucesso: false, codigo: 503, erro: "Falha ao contatar serviço de identidade do Google." });
    }
    if (resp.getResponseCode() !== 200) {
      registrarAuditoriaLimitada("LOGIN_TOKEN_INVALIDO", 300, "LOGIN_TOKEN_INVALIDO", "Desconhecido", "-", "-", "ERRO", "ID Token rejeitado pelo Google (registro agregado a cada 5 min)");
      return respostaCredencialInvalida();
    }
    try {
      tokenInfo = JSON.parse(resp.getContentText());
    } catch (e) {
      return respostaCredencialInvalida();
    }
  }

  // Token de outra aplicação ou de outro emissor: o e-mail dentro dele não pertence a quem o
  // apresentou (pode ser de uma vítima que entrou num site de terceiros), então a recusa é
  // anônima e NÃO conta como tentativa inválida desse e-mail (não leva à Blacklist).
  if (CONFIG.GOOGLE_CLIENT_ID && tokenInfo.aud !== CONFIG.GOOGLE_CLIENT_ID) {
    registrarAuditoriaLimitada("LOGIN_AUD_DIVERGENTE", 300, "LOGIN_TOKEN_INVALIDO", "Desconhecido", "-", "-", "ERRO", "Token emitido para outra aplicação cliente (registro agregado a cada 5 min)");
    return respostaJson({ sucesso: false, codigo: 401, erro: "Token emitido para outra aplicação cliente." });
  }

  if (CONFIG.GOOGLE_ISSUERS.indexOf(String(tokenInfo.iss || "")) === -1) {
    registrarAuditoriaLimitada("LOGIN_ISS_DIVERGENTE", 300, "LOGIN_TOKEN_INVALIDO", "Desconhecido", "-", "-", "ERRO", "Emissor do token não é o Google (registro agregado a cada 5 min)");
    return respostaCredencialInvalida();
  }

  const expSeg = Number(tokenInfo.exp || 0);
  if (!expSeg || expSeg * 1000 < Date.now()) {
    // Token expirado é situação normal (aba aberta há muito tempo): não conta como tentativa inválida
    return respostaCredencialInvalida();
  }

  // Nome e e-mail vêm do perfil Google do próprio solicitante (dado não confiável): sempre sanitizados
  const emailAutenticado = String(tokenInfo.email || "").toLowerCase().trim().slice(0, 254);
  const nomeGoogle = sanitizarCelula(String(tokenInfo.name || emailAutenticado.split("@")[0]).trim(), 120);

  // E-mail na Blacklist: recusa imediata, sem consultar whitelist nem gravar auditoria repetida
  if (emailEstaBloqueado(emailAutenticado)) {
    registrarAuditoriaLimitada("BL_" + emailAutenticado, 3600, "LOGIN_BLACKLIST", "-", emailAutenticado, "-", "BLOQUEADO", "Tentativa de e-mail bloqueado (registro agregado a cada 1 h)");
    return respostaBloqueioBlacklist();
  }

  // Daqui em diante o token é desta aplicação: cada recusa conta como tentativa inválida para o
  // e-mail (5 → Blacklist)
  const recusar = (codigo, motivo, mensagem) => {
    const bloqueou = registrarFalhaLogin(emailAutenticado, motivo);
    return bloqueou ? respostaBloqueioBlacklist() : respostaJson({ sucesso: false, codigo: codigo, erro: mensagem });
  };

  if (tokenInfo.email_verified !== "true" && tokenInfo.email_verified !== true) {
    return recusar(401, "E-mail Google não verificado", "O endereço de e-mail da conta Google não está verificado.");
  }

  // Garante que as abas de segurança ('Usuarios' e 'Auditoria') existam
  inicializarAbasSegurancaSeNecessario();

  // Consulta a Whitelist (Aba 'Usuarios')
  const usuario = buscarUsuarioAutorizado(emailAutenticado, true);
  if (!usuario) {
    return recusar(403, "E-mail não consta na Whitelist (Usuarios)", "Acesso restrito. Seu usuário não possui autorização para utilizar este sistema.");
  }

  if (usuario.status !== "ATIVO") {
    return recusar(403, "Usuário com Status INATIVO", "Acesso restrito. Seu cadastro encontra-se inativo.");
  }

  limparFalhasLogin(emailAutenticado);
  const novaSessao = criarSessao(usuario, Date.now());
  registrarAuditoria("LOGIN", usuario.nome, usuario.email, "-", "SUCESSO", `Perfil: ${usuario.perfil}`);

  return respostaJson({
    sucesso: true,
    sessionToken: novaSessao.sessionToken,
    expiraEm: novaSessao.expiraEm,
    usuario: usuarioPublico(usuario)
  });
}

function respostaBloqueioBlacklist() {
  return respostaJson({
    sucesso: false,
    codigo: 403,
    erro: "Acesso bloqueado após tentativas inválidas repetidas. Procure o administrador do sistema para liberar seu e-mail."
  });
}

/**
 * Cria uma sessão opaca de duração FIXA (CONFIG.SESSION_TTL_SECONDS).
 * origemEm = momento do login com Google (preservado nas renovações para limitar a cadeia).
 */
function criarSessao(usuario, origemEm) {
  const sessionToken = Utilities.getUuid() + "-" + Utilities.getUuid();
  const agora = Date.now();
  const expiraEm = agora + (CONFIG.SESSION_TTL_SECONDS * 1000);
  const dadosSessao = {
    email: usuario.email,
    nome: usuario.nome,
    perfil: usuario.perfil,
    origemEm: origemEm || agora,
    criadoEm: agora,
    expiraEm: expiraEm
  };
  CacheService.getScriptCache().put("SESS_" + sessionToken, JSON.stringify(dadosSessao), CONFIG.SESSION_TTL_SECONDS);
  return { sessionToken: sessionToken, expiraEm: expiraEm };
}

function validarSessao(sessionToken) {
  if (!sessionToken || sessionToken.length > 200) return null;
  const cache = CacheService.getScriptCache();
  const raw = cache.get("SESS_" + sessionToken);
  if (!raw) return null;

  try {
    const sessao = JSON.parse(raw);
    // Sessão fixa: SEM renovação automática a cada requisição (a renovação é explícita via auth/refresh)
    if (!sessao.expiraEm || Date.now() > sessao.expiraEm) {
      cache.remove("SESS_" + sessionToken);
      return null;
    }
    return sessao;
  } catch (e) {
    return null;
  }
}

/**
 * auth/refresh — Renova a sessão SOMENTE quando necessário:
 * - aceita apenas nos últimos CONFIG.SESSION_REFRESH_JANELA_SECONDS da sessão (antes disso devolve a atual);
 * - o usuário já foi revalidado na whitelist (ATIVO) pelo middleware antes de chegar aqui;
 * - emite um token NOVO e encurta o antigo para um período de tolerância (requisições em andamento);
 * - a cadeia de renovações não ultrapassa CONFIG.SESSION_MAX_AGE_SECONDS desde o login com Google.
 */
function renovarSessao(tokenAtual, sessao, usuario) {
  const restanteMs = sessao.expiraEm - Date.now();
  if (restanteMs > CONFIG.SESSION_REFRESH_JANELA_SECONDS * 1000) {
    return respostaJson({ sucesso: true, renovada: false, sessionToken: tokenAtual, expiraEm: sessao.expiraEm });
  }

  const origemEm = sessao.origemEm || sessao.criadoEm || Date.now();
  if (Date.now() - origemEm > CONFIG.SESSION_MAX_AGE_SECONDS * 1000) {
    return respostaJson({ sucesso: false, codigo: 401, erro: "Sua sessão atingiu o tempo máximo. Faça login novamente com sua conta Google." });
  }

  const nova = criarSessao(usuario, origemEm);

  // Token antigo: mantém só pelo período de tolerância, já marcado como substituído
  const cache = CacheService.getScriptCache();
  const graca = Math.min(CONFIG.SESSION_GRACE_SECONDS, Math.max(1, Math.floor(restanteMs / 1000)));
  sessao.expiraEm = Math.min(sessao.expiraEm, Date.now() + graca * 1000);
  sessao.substituida = true;
  // Liga o token antigo ao novo: um logout feito com o antigo (renovação ainda em voo no
  // aparelho) revoga também o novo, que o aparelho talvez nem chegue a guardar
  sessao.sucessor = nova.sessionToken;
  cache.put("SESS_" + tokenAtual, JSON.stringify(sessao), graca);

  return respostaJson({ sucesso: true, renovada: true, sessionToken: nova.sessionToken, expiraEm: nova.expiraEm });
}

function revogarSessao(sessionToken, email) {
  if (!sessionToken) return;
  const cache = CacheService.getScriptCache();
  // Segue a cadeia de renovações a partir deste token (curta: o antigo só vive a janela de graça)
  let atual = String(sessionToken);
  for (let i = 0; atual && i < 20; i++) {
    let proximo = "";
    try {
      const raw = cache.get("SESS_" + atual);
      if (raw) proximo = String(JSON.parse(raw).sucessor || "");
    } catch (e) {}
    cache.remove("SESS_" + atual);
    atual = proximo;
  }
  registrarAuditoria("LOGOUT", "-", email || "-", "-", "SUCESSO", "Sessão revogada");
}

function exigirPerfilAdmin(usuario, rota) {
  if (!usuario || usuario.perfil !== "ADMIN") {
    registrarAuditoria("ACESSO_ADMIN_NEGADO", usuario ? usuario.nome : "-", usuario ? usuario.email : "-", "-", "NEGADO", `Tentativa de acesso à rota ${rota}`);
    throw new Error("FORBIDDEN_ADMIN");
  }
}

/**
 * ============================================================================
 * MATRIZ DE PERMISSÕES (Spec 02) — ADMIN, SUPERVISOR, PUBLICADOR
 * ============================================================================
 * Decisões (spec/DECISOES.md, 2026-11-20): SUPERVISOR vê gestão (nomes, Em Campo, S-13),
 * devolve cartão de outro dirigente (ScriptProperty SUPERVISOR_PODE_DEVOLVER_ALHEIO, padrão true)
 * e vê só a auditoria de territórios, sem e-mails. PUBLICADOR não vê Em Campo nem S-13.
 */
const PERFIS_VALIDOS = ["ADMIN", "SUPERVISOR", "PUBLICADOR"];

const PERMISSOES = {
  "gestao.visualizar": ["ADMIN", "SUPERVISOR"],          // nomes nos ciclos, Em Campo, S-13, dashboard
  "territorios.devolverAlheio": ["ADMIN", "SUPERVISOR"],  // SUPERVISOR depende da ScriptProperty
  "territorios.foraDaFila": ["ADMIN"],
  "territorios.designar": ["ADMIN"],
  "territorios.inativar": ["ADMIN"],
  "territorios.compartilhar": ["ADMIN", "SUPERVISOR"],     // link público de qualquer cartão (o dirigente compartilha o seu)                     // spec 03: inativar / reativar
  "progresso.alheio": ["ADMIN"],                          // marcar prédio/quadra/casa de cartão alheio
  "pontos.verEnderecos": ["ADMIN"],
  "pontos.importar": ["ADMIN"],
  "predios.revisar": ["ADMIN"],
  "auditoria.territorios": ["ADMIN", "SUPERVISOR"],
  "auditoria.completa": ["ADMIN"],
  "usuarios.verEmail": ["ADMIN"],
  "usuarios.gerenciar": ["ADMIN"],
  "lembretes.disparar": ["ADMIN"]
};

function normalizarPerfil(valor) {
  const p = String(valor || "").toUpperCase().trim();
  return PERFIS_VALIDOS.indexOf(p) >= 0 ? p : "PUBLICADOR";
}

function temPermissao(usuario, acao) {
  if (!usuario) return false;
  const perfil = normalizarPerfil(usuario.perfil);
  if ((PERMISSOES[acao] || []).indexOf(perfil) === -1) return false;
  if (acao === "territorios.devolverAlheio" && perfil === "SUPERVISOR") {
    return lerPropriedade("SUPERVISOR_PODE_DEVOLVER_ALHEIO", "true") === "true";
  }
  return true;
}

/** Lista enviada ao cliente só para montar a interface; o servidor sempre revalida. */
function permissoesDoUsuario(usuario) {
  return Object.keys(PERMISSOES).filter(acao => temPermissao(usuario, acao));
}

function exigirPermissao(usuario, acao, rota) {
  if (!temPermissao(usuario, acao)) {
    registrarAuditoria("ACESSO_NEGADO", usuario ? usuario.nome : "-", usuario ? usuario.email : "-", "-", "NEGADO", `Rota ${rota} exige ${acao} (perfil ${usuario ? usuario.perfil : "-"})`);
    throw new Error("FORBIDDEN:" + acao);
  }
}

/**
 * Inicializa e popula automaticamente as abas 'Usuarios' e 'Auditoria' caso ainda não existam
 */
function inicializarAbasSegurancaSeNecessario() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheetUsuarios = ss.getSheetByName("Usuarios");

  if (!sheetUsuarios) {
    sheetUsuarios = ss.insertSheet("Usuarios");
    sheetUsuarios.appendRow([
      "Id", "Nome", "Email", "Perfil", "Status", "CriadoEm", "CriadoPor", "UltimoAcesso", "UltimaAtividade"
    ]);
    const agora = new Date();
    const emailProprietario = String(CONFIG.ADMIN_ROOT_EMAIL || "").toLowerCase().trim();
    if (emailProprietario) {
      sheetUsuarios.appendRow([
        "USR-001", "Administrador", emailProprietario, "ADMIN", "ATIVO", agora, "SISTEMA", agora, "BOOT"
      ]);
    }
  }

  let sheetAuditoria = ss.getSheetByName("Auditoria");
  if (!sheetAuditoria) {
    sheetAuditoria = ss.insertSheet("Auditoria");
    sheetAuditoria.appendRow([
      "IdOperacao", "DataHora", "Usuario", "Email", "Acao", "Territorio", "Resultado", "Detalhes"
    ]);
  }
}

/**
 * Busca usuário na aba 'Usuarios' utilizando o e-mail como identificador único
 */
function buscarUsuarioAutorizado(email, atualizarAcesso) {
  if (!email) return null;
  const emailLimpo = String(email).toLowerCase().trim();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName("Usuarios");

  if (!sheet) {
    inicializarAbasSegurancaSeNecessario();
    sheet = ss.getSheetByName("Usuarios");
  }

  const dados = sheet.getDataRange().getValues();
  for (let i = 1; i < dados.length; i++) {
    const rowEmail = String(dados[i][2] || "").toLowerCase().trim();
    if (rowEmail === emailLimpo) {
      if (atualizarAcesso) {
        sheet.getRange(i + 1, 8).setValue(new Date());
      }
      return {
        id: String(dados[i][0] || `USR-${i}`),
        nome: String(dados[i][1] || "").trim(),
        email: rowEmail,
        perfil: normalizarPerfil(dados[i][3]),
        status: String(dados[i][4] || "INATIVO").toUpperCase().trim(),
        linhaPlanilha: i + 1
      };
    }
  }
  return null;
}

function atualizarUltimaAtividadeUsuario(email, descricaoAtividade) {
  try {
    const u = buscarUsuarioAutorizado(email, false);
    if (u && u.linhaPlanilha) {
      const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName("Usuarios");
      sheet.getRange(u.linhaPlanilha, 9).setValue("'" + `${descricaoAtividade} (${Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "dd/MM/yyyy HH:mm")})`);
    }
  } catch (e) {}
}

/**
 * ============================================================================
 * CAMADA 5: LEITURA E REGRAS DE NEGÓCIO DOS 94 TERRITÓRIOS + GEOMETRIA MAPA
 * ============================================================================
 */
/**
 * ============================================================================
 * LISTAGEM CONSOLIDADA COM CACHE (Spec 06, fase 2)
 * ============================================================================
 * A listagem é montada em três etapas:
 *   1. BASE      — abas BASE, DASHBOARD e Respostas -> situação de cada território, igual para todos
 *                  os usuários (guarda campos internos "_..." que NUNCA saem na resposta).
 *   2. PROGRESSO — abas Predios e QuadrasTrabalhadas (o que já foi trabalhado em campo).
 *   3. PROJEÇÃO  — aplica as regras de visibilidade por usuário (LGPD/RBAC) sobre 1 + 2.
 * As etapas 1 e 2 ficam no CacheService (em partes, por causa do limite de 100 KB por chave) e são
 * invalidadas por toda escrita feita pela API (executarComLock) e por edição manual (onEdit).
 * Solicitar e devolver decidem SEMPRE sobre leitura nova da planilha ({ fresco: true }).
 */
const CACHE_LISTAGEM = {
  PREFIXO: "LST1_",
  TAMANHO_PARTE: 45000,      // caracteres por chave (folga para acentos em UTF-8 dentro dos 100 KB)
  TTL_PADRAO_SECONDS: 600,   // rede de segurança para alterações que não passam pela API nem pelo onEdit
  TTL_GERACAO_SECONDS: 21600,
  GRUPOS: ["BASE", "PROG"]
};

/** Validade do cache da listagem. ScriptProperty CACHE_LISTAGEM_TTL_SECONDS = 0 desliga o cache. */
function ttlCacheListagem() {
  const v = Number(lerPropriedade("CACHE_LISTAGEM_TTL_SECONDS", CACHE_LISTAGEM.TTL_PADRAO_SECONDS));
  if (!isFinite(v) || v <= 0) return 0;
  return Math.min(Math.floor(v), 21600);
}

/** Resumo curto e estável de um texto (cyrb53): identifica a versão do conteúdo, não é criptográfico. */
function resumirConteudo(texto) {
  const str = String(texto);
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36) + "-" + str.length.toString(36);
}

function cacheLerVarios(cache, chaves) {
  if (typeof cache.getAll === "function") return cache.getAll(chaves) || {};
  const achados = {};
  for (const chave of chaves) {
    const v = cache.get(chave);
    if (v !== null && v !== undefined) achados[chave] = v;
  }
  return achados;
}

function inicioDoDiaMs() {
  const agora = new Date();
  return new Date(agora.getFullYear(), agora.getMonth(), agora.getDate()).getTime();
}

/**
 * "Geração" de um grupo: muda a cada invalidação. Uma cópia só vale se foi gravada na geração
 * atual — assim, uma leitura que começou antes de uma escrita não deixa dado antigo no cache.
 */
function lerGeracaoListagem(grupo) {
  try {
    return String(CacheService.getScriptCache().get(CACHE_LISTAGEM.PREFIXO + grupo + "_GER") || "");
  } catch (e) {
    return "";
  }
}

/** Invalida os grupos informados (padrão: todos). Chamada por toda escrita e pelo onEdit. */
function invalidarCacheListagem(grupos) {
  const lista = Array.isArray(grupos) ? grupos : CACHE_LISTAGEM.GRUPOS;
  try {
    const cache = CacheService.getScriptCache();
    for (const grupo of lista) {
      cache.put(
        CACHE_LISTAGEM.PREFIXO + grupo + "_GER",
        Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10),
        CACHE_LISTAGEM.TTL_GERACAO_SECONDS
      );
    }
  } catch (e) {
    // Cache é otimização: falha aqui não pode derrubar a operação de escrita
  }
}

/** Lê só o "cabeçalho" da cópia (versão, dia, geração) e confere se ainda vale. */
function lerMetaListagem(grupo) {
  if (!ttlCacheListagem()) return null;
  try {
    const prefixo = CACHE_LISTAGEM.PREFIXO + grupo;
    const achados = cacheLerVarios(CacheService.getScriptCache(), [prefixo + "_META", prefixo + "_GER"]);
    if (!achados[prefixo + "_META"]) return null;
    const meta = JSON.parse(achados[prefixo + "_META"]);
    if (!meta || meta.ger !== String(achados[prefixo + "_GER"] || "")) return null;
    if (meta.dia !== inicioDoDiaMs()) return null;   // RECENTE x DISPONÍVEL depende da data de hoje
    return meta;
  } catch (e) {
    return null;
  }
}

function lerConsolidacaoEmCache(grupo) {
  const meta = lerMetaListagem(grupo);
  if (!meta) return null;
  try {
    const chaves = [];
    for (let i = 0; i < meta.partes; i++) chaves.push(CACHE_LISTAGEM.PREFIXO + grupo + "_" + meta.id + "_" + i);
    const achados = cacheLerVarios(CacheService.getScriptCache(), chaves);
    let texto = "";
    for (const chave of chaves) {
      if (typeof achados[chave] !== "string") return null;   // parte expirada/removida: reconstrói
      texto += achados[chave];
    }
    if (texto.length !== meta.tamanho) return null;
    const objeto = JSON.parse(texto);
    objeto.versao = meta.versao;
    return objeto;
  } catch (e) {
    return null;
  }
}

/** Grava a cópia em partes. geracaoLida = geração observada ANTES de ler a planilha. */
function gravarConsolidacaoEmCache(grupo, objeto, geracaoLida) {
  const ttl = ttlCacheListagem();
  if (!ttl) return;
  try {
    const cache = CacheService.getScriptCache();
    const texto = JSON.stringify(objeto);
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    const valores = {};
    let partes = 0;
    for (let pos = 0; pos < texto.length; pos += CACHE_LISTAGEM.TAMANHO_PARTE) {
      valores[CACHE_LISTAGEM.PREFIXO + grupo + "_" + id + "_" + partes] = texto.slice(pos, pos + CACHE_LISTAGEM.TAMANHO_PARTE);
      partes++;
    }
    if (typeof cache.putAll === "function") {
      cache.putAll(valores, ttl);
    } else {
      for (const chave in valores) cache.put(chave, valores[chave], ttl);
    }
    // O cabeçalho vai por último: só passa a existir depois de todas as partes gravadas
    cache.put(
      CACHE_LISTAGEM.PREFIXO + grupo + "_META",
      JSON.stringify({ id: id, partes: partes, tamanho: texto.length, versao: objeto.versao, dia: objeto.dia, ger: String(geracaoLida || "") }),
      ttl
    );
  } catch (e) {
    // Valor grande demais ou cache indisponível: segue sem cache
  }
}

/**
 * Etapa 1 (BASE). fresco = true ignora o cache e não grava nele (uso das transações).
 */
function obterBaseTerritorios(fresco) {
  const inicio = Date.now();
  if (!fresco) {
    const emCache = lerConsolidacaoEmCache("BASE");
    if (emCache) {
      medirFonte("base", "cache");
      medirEtapa("base", Date.now() - inicio);
      return emCache;
    }
  }
  const geracao = fresco ? "" : lerGeracaoListagem("BASE");
  const base = consolidarBaseTerritorios();
  base.versao = resumirConteudo(JSON.stringify(base.territorios));
  if (!fresco) gravarConsolidacaoEmCache("BASE", base, geracao);
  medirFonte("base", fresco ? "fresco" : "planilha");
  medirEtapa("base", Date.now() - inicio);
  return base;
}

/**
 * Etapa 2 (PROGRESSO): prédios do cartão e alfinetes de quadras, por número de território.
 */
function obterProgressoCampo(fresco, base) {
  const inicio = Date.now();
  if (!fresco) {
    const emCache = lerConsolidacaoEmCache("PROG");
    if (emCache) {
      medirFonte("prog", "cache");
      medirEtapa("prog", Date.now() - inicio);
      return emCache;
    }
  }
  const geracao = fresco ? "" : lerGeracaoListagem("PROG");
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const numerosAtivos = new Set(base.territorios.map(t => t._chave));
  const progresso = {
    dia: inicioDoDiaMs(),
    // Descarta qualquer prédio fora dos territórios ativos
    predios: carregarPrediosPorTerritorio(ss, numerosAtivos),
    // Alfinetes de quadras já trabalhadas (só existem enquanto o cartão está em campo)
    quadras: carregarQuadrasPorTerritorio(ss),
    // Casas do interior (spec 07): só vão na projeção de quem está com o cartão ou ADMIN
    pontos: carregarPontosRuraisPorTerritorio(ss, numerosAtivos)
  };
  progresso.versao = resumirConteudo(JSON.stringify([progresso.predios, progresso.quadras, progresso.pontos]));
  if (!fresco) gravarConsolidacaoEmCache("PROG", progresso, geracao);
  medirFonte("prog", fresco ? "fresco" : "planilha");
  medirEtapa("prog", Date.now() - inicio);
  return progresso;
}

/**
 * Lista consolidada já com a visibilidade do usuário aplicada.
 * opcoes.fresco = true: lê tudo da planilha (decisões transacionais: solicitar e devolver).
 */
function listarTodosTerritoriosConsolidados(usuarioSolicitante, opcoes) {
  const fresco = Boolean(opcoes && opcoes.fresco);
  const base = obterBaseTerritorios(fresco);
  const progresso = obterProgressoCampo(fresco, base);
  return projetarTerritoriosParaUsuario(base, progresso, usuarioSolicitante);
}

/**
 * Etapa 1: lê BASE, DASHBOARD e Respostas e devolve a situação NEUTRA de cada território.
 * Campos "_..." (e-mail e nome de quem está com o cartão, ciclos com e-mail) são internos:
 * só projetarTerritoriosParaUsuario decide o que cada usuário pode ver.
 */
function consolidarBaseTerritorios() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheetBase = ss.getSheetByName("BASE");
  const sheetDash = ss.getSheetByName("DASHBOARD");
  const sheetResp = ss.getSheetByName("Respostas");

  // 1. Mapear metadados e polígonos WKT da aba 'BASE'
  const mapaBase = {};
  if (sheetBase) {
    const dadosBase = sheetBase.getDataRange().getValues();
    const cabecalho = dadosBase[0].map(c => String(c).trim());
    const idxWkt = cabecalho.indexOf("wkt_geom");
    const idxSit = cabecalho.indexOf("SITUACAO");
    const idxNum = cabecalho.indexOf("NUM_TER");
    const idxDesc = cabecalho.indexOf("DESC_TERRITORIO");

    for (let i = 1; i < dadosBase.length; i++) {
      const num = String(dadosBase[i][idxNum] || "").trim().replace(/^0+/, "");
      if (!num) continue;
      mapaBase[num] = {
        numero: num,
        bairro: String(dadosBase[i][idxDesc] || "Centro").trim(),
        tipo: String(dadosBase[i][idxSit] || "Urbana").trim() === "Rural" ? "Rural" : "Cidade",
        wkt: idxWkt >= 0 ? String(dadosBase[i][idxWkt] || "") : ""
      };
    }
  }

  // 2. Mapear links de PDF da aba 'DASHBOARD' (se houver)
  const mapaPdf = {};
  if (sheetDash) {
    const dadosDash = sheetDash.getDataRange().getValues();
    for (let i = 1; i < dadosDash.length; i++) {
      const num = String(dadosDash[i][0] || "").trim().replace(/^0+/, "");
      if (!num) continue;
      mapaPdf[num] = {
        nomePdf: String(dadosDash[i][4] || "").trim(),
        bairroDash: String(dadosDash[i][6] || "").trim()
      };
    }
  }

  // 2b. Territórios inativados (spec 03): último evento INATIVAR/REATIVAR de cada número
  const inativacoes = carregarInativacoes(ss);

  // 3. Processar todo o histórico da aba 'Respostas' de forma 100% independente da ordem das linhas
  const emailPorNomeFallback = {};
  const historicoPorTerritorio = {};

  if (sheetResp) {
    const dadosResp = sheetResp.getDataRange().getValues();
    for (let i = 1; i < dadosResp.length; i++) {
      const carimboRaw = dadosResp[i][0];
      const nomeDirigente = String(dadosResp[i][1] || "").trim();
      const num = String(dadosResp[i][2] || "").trim().replace(/^0+/, "");
      const acao = String(dadosResp[i][3] || "").trim();
      const dataControleRaw = dadosResp[i][4];
      const emailRaw = String(dadosResp[i][5] || "").toLowerCase().trim();
      const tipoResp = String(dadosResp[i][6] || "").trim();

      if (!num || (acao !== "Solicitar" && acao !== "Devolver")) continue;

      if (emailRaw && emailRaw.includes("@") && !emailRaw.endsWith(".comf")) {
        emailPorNomeFallback[nomeDirigente.toLowerCase()] = emailRaw;
      }

      const ts = extrairTimestamp(carimboRaw) || extrairTimestamp(dataControleRaw) || 0;
      const dtControleTs = extrairTimestamp(dataControleRaw) || ts;

      if (!historicoPorTerritorio[num]) historicoPorTerritorio[num] = [];
      historicoPorTerritorio[num].push({
        timestamp: ts,
        dataControleTs: dtControleTs,
        nome: nomeDirigente,
        acao: acao,
        email: emailRaw,
        tipo: tipoResp
      });
    }
  }

  // Unificar lista de todos os números de territórios (BASE + DASHBOARD + Respostas)
  const todosNumerosSet = new Set([
    ...Object.keys(mapaBase),
    ...Object.keys(mapaPdf),
    ...Object.keys(historicoPorTerritorio)
  ]);

  const listaNumeros = Array.from(todosNumerosSet).sort((a, b) => Number(a) - Number(b));
  const hojeMeiaNoiteMs = inicioDoDiaMs();
  const fusoScript = Session.getScriptTimeZone();
  const resultado = [];

  for (const num of listaNumeros) {
    const infoBase = mapaBase[num] || { numero: num, bairro: (mapaPdf[num] && mapaPdf[num].bairroDash) || "Território " + num, tipo: "Cidade", wkt: "" };
    const hist = historicoPorTerritorio[num] || [];

    // Ordenação decrescente imune à ordem da planilha (Carimbo desc -> "Devolver" > "Solicitar")
    hist.sort((a, b) => {
      if (b.timestamp !== a.timestamp) return b.timestamp - a.timestamp;
      if (a.acao !== b.acao) return a.acao === "Devolver" ? -1 : 1;
      return 0;
    });

    let ultimaAcao = "Nunca Usado";
    let ultimaDataIso = "";
    let statusReal = "DISPONÍVEL";
    let dirigenteAtual = "";
    let emailAtual = "";

    if (hist.length > 0) {
      const ultimo = hist[0];
      ultimaAcao = ultimo.acao;
      const tsRef = ultimo.dataControleTs || ultimo.timestamp;
      ultimaDataIso = tsRef ? Utilities.formatDate(new Date(tsRef), fusoScript, "yyyy-MM-dd") : "";
      const emailResolvido = ultimo.email || emailPorNomeFallback[ultimo.nome.toLowerCase()] || "";

      if (ultimo.acao === "Solicitar") {
        statusReal = "OCUPADO";
        dirigenteAtual = ultimo.nome;
        emailAtual = emailResolvido;
      } else {
        const dtRef = new Date(tsRef);
        const dtRefMeiaNoiteMs = new Date(dtRef.getFullYear(), dtRef.getMonth(), dtRef.getDate()).getTime();
        const diasCorridos = Math.floor((hojeMeiaNoiteMs - dtRefMeiaNoiteMs) / (1000 * 60 * 60 * 24));
        statusReal = diasCorridos <= CONFIG.DIAS_RECENTE ? "RECENTE" : "DISPONÍVEL";
        dirigenteAtual = ultimo.nome;
      }
    }

    // Montar ciclos históricos (Solicitar -> Devolver) em ordem cronológica
    const histCronologico = [...hist].reverse();
    const ciclos = [];
    let cicloAberto = null;

    for (const mov of histCronologico) {
      const tsMov = mov.dataControleTs || mov.timestamp;
      const dataIso = tsMov ? Utilities.formatDate(new Date(tsMov), fusoScript, "yyyy-MM-dd") : "";
      if (mov.acao === "Solicitar") {
        if (cicloAberto) {
          ciclos.push(cicloAberto);
        }
        cicloAberto = {
          dirigente: mov.nome,
          _email: mov.email || emailPorNomeFallback[mov.nome.toLowerCase()] || "",
          dataDesignacao: dataIso,
          dataConclusao: ""
        };
      } else if (mov.acao === "Devolver") {
        if (cicloAberto) {
          cicloAberto.dataConclusao = dataIso;
          if (!cicloAberto.dirigente && mov.nome) cicloAberto.dirigente = mov.nome;
          ciclos.push(cicloAberto);
          cicloAberto = null;
        } else {
          ciclos.push({
            dirigente: mov.nome,
            _email: mov.email || emailPorNomeFallback[mov.nome.toLowerCase()] || "",
            dataDesignacao: "",
            dataConclusao: dataIso
          });
        }
      }
    }
    if (cicloAberto) {
      ciclos.push(cicloAberto);
    }

    // Inativo prevalece sobre o status calculado (a inativação já devolveu o cartão, se estava em campo)
    const inativacao = inativacoes[num] || null;
    if (inativacao) statusReal = "INATIVO";

    resultado.push({
      _chave: num,
      numero: Number(num),
      codigoComposto: `${num} - ${infoBase.bairro}`,
      bairro: infoBase.bairro,
      tipo: infoBase.tipo,
      statusReal: statusReal,
      ultimaAcao: ultimaAcao,
      ultimaData: ultimaDataIso,
      nomePdf: (mapaPdf[num] && mapaPdf[num].nomePdf) || `Mapa_PatoBranco_${infoBase.bairro}_${num}.pdf`,
      wkt: infoBase.wkt,
      _dirigente: dirigenteAtual,
      _emailPosse: emailAtual,
      _ciclos: ciclos,
      _inativacao: inativacao
    });
  }

  // Ordenação padrão por antiguidade (nunca trabalhados ou devolvidos há mais tempo primeiro);
  // ocupados depois e inativos por último
  const pesoStatus = t => t.statusReal === "INATIVO" ? 2 : t.statusReal === "OCUPADO" ? 1 : 0;
  resultado.sort((a, b) => {
    const aOcupado = pesoStatus(a);
    const bOcupado = pesoStatus(b);
    if (aOcupado !== bOcupado) return aOcupado - bOcupado;

    if (a.ultimaData !== b.ultimaData) {
      if (!a.ultimaData) return -1;
      if (!b.ultimaData) return 1;
      return a.ultimaData.localeCompare(b.ultimaData);
    }
    return Number(a.numero) - Number(b.numero);
  });

  return { dia: hojeMeiaNoiteMs, territorios: resultado };
}

/**
 * Etapa 3: aplica as regras de visibilidade por usuário e anexa o progresso em campo.
 * Monta objetos novos, campo a campo: nenhum campo interno "_..." chega à resposta.
 */
function projetarTerritoriosParaUsuario(base, progresso, usuarioSolicitante) {
  const veGestao = temPermissao(usuarioSolicitante, "gestao.visualizar");
  const veEmail = temPermissao(usuarioSolicitante, "usuarios.verEmail");
  const veEnderecosPontos = temPermissao(usuarioSolicitante, "pontos.verEnderecos");
  const emailUsuario = usuarioSolicitante ? String(usuarioSolicitante.email || "") : "";
  const nomeUsuario = usuarioSolicitante ? String(usuarioSolicitante.nome || "").toLowerCase() : "";
  const emailSolicitante = emailUsuario.toLowerCase();
  const podeVerNomesHistorico = veGestao || lerPropriedade("EXPOR_NOMES_HISTORICO", "false") === "true";
  const predios = (progresso && progresso.predios) || {};
  const quadras = (progresso && progresso.quadras) || {};

  return base.territorios.filter(t => t.statusReal !== "INATIVO" || veGestao).map(t => {
    const ocupado = t.statusReal === "OCUPADO";

    // Identificador único por e-mail (ou match de nome caso linha manual antiga não tenha e-mail)
    const emMinhaPosse = Boolean(
      ocupado && usuarioSolicitante && (
        (t._emailPosse && t._emailPosse === emailUsuario) ||
        (!t._emailPosse && String(t._dirigente || "").toLowerCase() === nomeUsuario)
      )
    );

    // LGPD (minimização): o nome de quem trabalhou cada ciclo só é enviado a ADMIN
    // ou ao próprio dirigente. Reverter com a ScriptProperty EXPOR_NOMES_HISTORICO = true.
    const ciclosPublicos = (t._ciclos || []).map(c => ({
      dirigente: (podeVerNomesHistorico || (emailSolicitante && c._email === emailSolicitante)) ? c.dirigente : "",
      dataDesignacao: c.dataDesignacao,
      dataConclusao: c.dataConclusao
    }));

    const listaPredios = predios[String(t.numero)] || [];
    const listaPontos = ((progresso && progresso.pontos) || {})[String(t.numero)] || [];
    // LGPD: endereços das casas só para quem está com o cartão (ou ADMIN); os demais veem só a contagem
    const vePontos = veEnderecosPontos || emMinhaPosse;

    return {
      numero: t.numero,
      codigoComposto: t.codigoComposto,
      bairro: t.bairro,
      tipo: t.tipo,
      statusReal: t.statusReal,
      ultimaAcao: t.ultimaAcao,
      ultimaData: t.ultimaData,
      dirigente: veGestao || ocupado ? t._dirigente : "",
      emailDirigente: veEmail ? t._emailPosse : "",
      emMinhaPosse: emMinhaPosse,
      nomePdf: t.nomePdf,
      wkt: t.wkt,
      ciclos: ciclosPublicos,
      predios: listaPredios,
      totalPredios: listaPredios.length,
      quadrasTrabalhadas: ocupado ? (quadras[String(t.numero)] || []) : [],
      pontosRurais: vePontos ? listaPontos : [],
      totalPontosRurais: listaPontos.length,
      pontosRuraisVisitados: listaPontos.filter(p => p.visitadoEm).length,
      inativacao: t._inativacao ? { em: t._inativacao.em, motivo: t._inativacao.motivo, observacao: t._inativacao.observacao } : null
    };
  });
}

/**
 * Versão da listagem para um usuário: muda quando muda a BASE, o PROGRESSO ou o que o usuário
 * pode ver (perfil, conta, EXPOR_NOMES_HISTORICO). É o que o cliente devolve em versaoConhecida.
 */
function montarVersaoListagem(versaoBase, versaoProgresso, usuario) {
  const visao = [
    normalizarPerfil(usuario && usuario.perfil).charAt(0),
    lerPropriedade("EXPOR_NOMES_HISTORICO", "false") === "true" ? "N" : "",
    resumirConteudo(String((usuario && usuario.email) || "").toLowerCase() + "|" + String((usuario && usuario.nome) || "").toLowerCase())
  ].join("");
  return versaoBase + "." + versaoProgresso + "." + visao;
}

/**
 * Rota territorios/listar.
 * - versaoConhecida: se o cliente já tem exatamente esta versão, responde { naoModificado: true }
 *   sem montar (e, com cache quente, sem ler) a listagem.
 * - geometriaSeparada: true -> os polígonos (wkt) saem dos territórios e vão em `geometria`,
 *   enviados só quando versaoGeometria do cliente difere. Clientes antigos continuam recebendo
 *   wkt dentro de cada território.
 */
function responderListagemTerritorios(usuario, payload) {
  const inicio = Date.now();
  const versaoCliente = String((payload && payload.versaoConhecida) || "");
  const resposta = { sucesso: true, usuario: usuarioPublico(usuario), config: configClienteAutenticado() };

  // Caminho rápido: só os cabeçalhos do cache bastam para saber que nada mudou
  if (versaoCliente) {
    const metaBase = lerMetaListagem("BASE");
    const metaProg = metaBase ? lerMetaListagem("PROG") : null;
    if (metaBase && metaProg && montarVersaoListagem(metaBase.versao, metaProg.versao, usuario) === versaoCliente) {
      resposta.naoModificado = true;
      resposta.versao = versaoCliente;
      registrarTempoListagem(inicio, "nao-modificado-cache");
      return respostaJson(resposta);
    }
  }

  const base = obterBaseTerritorios(false);
  const progresso = obterProgressoCampo(false, base);
  resposta.versao = montarVersaoListagem(base.versao, progresso.versao, usuario);

  if (versaoCliente && versaoCliente === resposta.versao) {
    resposta.naoModificado = true;
    registrarTempoListagem(inicio, "nao-modificado");
    return respostaJson(resposta);
  }

  const territorios = projetarTerritoriosParaUsuario(base, progresso, usuario);

  if (payload && payload.geometriaSeparada === true) {
    const wkts = {};
    for (const t of territorios) {
      if (t.wkt) wkts[String(t.numero)] = t.wkt;
      delete t.wkt;
    }
    const versaoGeometria = resumirConteudo(JSON.stringify(wkts));
    resposta.geometria = { versao: versaoGeometria };
    if (String(payload.versaoGeometria || "") !== versaoGeometria) resposta.geometria.wkts = wkts;
  }

  resposta.territorios = territorios;
  registrarTempoListagem(inicio, "completa");
  return respostaJson(resposta);
}

/** Medição (Spec 06, fase 0): tempo da listagem no log de execuções do Apps Script. */
function registrarTempoListagem(inicioMs, tipo) {
  try {
    console.log(JSON.stringify({ medicao: "territorios/listar", tipo: tipo, ms: Date.now() - inicioMs }));
  } catch (e) {}
}

/**
 * Gatilho simples do Google Sheets: qualquer edição manual na planilha invalida o cache da listagem.
 * (Inclusões por formulário ou por outros scripts não disparam onEdit; para elas vale o TTL.)
 */
function onEdit() {
  invalidarCacheListagem();
}

/**
 * ============================================================================
 * CAMADA 10: OPERAÇÕES TRANSACIONAIS COM CONTROLE DE CONCORRÊNCIA (LockService)
 * ============================================================================
 */
/**
 * gruposCache: grupos do cache da listagem que a operação pode alterar (padrão: todos).
 * A invalidação acontece ainda com o lock em mãos, antes de liberar a próxima operação.
 */
function executarComLock(callbackTransacional, gruposCache) {
  const lock = LockService.getScriptLock();
  const inicioEspera = Date.now();
  const obteve = lock.tryLock(15000);
  medirEtapa("esperaLock", Date.now() - inicioEspera);
  if (!obteve) {
    medirFlag("lock429");
    return respostaJson({
      sucesso: false,
      codigo: 429,
      erro: "Concorrência detectada: outro dirigente está registrando uma operação neste exato instante. Aguarde alguns segundos e tente novamente."
    });
  }
  const inicioLock = Date.now();
  try {
    return callbackTransacional();
  } finally {
    invalidarCacheListagem(gruposCache);
    lock.releaseLock();
    medirEtapa("dentroLock", Date.now() - inicioLock);
  }
}

function solicitarTerritorioTransacional(usuario, payload) {
  let listaBruta = [];
  if (payload && Array.isArray(payload.numerosTerritorios)) {
    listaBruta = payload.numerosTerritorios;
  } else if (payload && payload.numeroTerritorio !== undefined) {
    listaBruta = [payload.numeroTerritorio];
  } else if (typeof payload === "number" || typeof payload === "string") {
    listaBruta = [payload];
  }

  const numeros = Array.from(new Set(
    listaBruta
      .map(n => String(n || "").trim().replace(/^0+/, ""))
      .filter(n => n && !isNaN(Number(n)))
  ));

  if (numeros.length === 0) {
    return respostaJson({ sucesso: false, codigo: 400, erro: "Selecione ao menos 1 território válido." });
  }
  if (numeros.length > 3) {
    return respostaJson({ sucesso: false, codigo: 400, erro: "Você pode selecionar no máximo 3 territórios por solicitação." });
  }

  // Decisão transacional: sempre sobre leitura nova da planilha, nunca do cache
  const todos = listarTodosTerritoriosConsolidados(usuario, { fresco: true });
  const selecionados = [];
  const conflitos = [];

  for (const num of numeros) {
    const territorio = todos.find(t => String(t.numero) === num);
    if (!territorio) {
      registrarAuditoria("SOLICITAR_TERRITORIO", usuario.nome, usuario.email, num, "ERRO", "Território inexistente");
      return respostaJson({ sucesso: false, codigo: 404, erro: `O território ${num} não existe na base.` });
    }
    if (territorio.statusReal !== "DISPONÍVEL") {
      conflitos.push({
        numero: territorio.numero,
        bairro: territorio.bairro,
        statusReal: territorio.statusReal,
        dirigente: territorio.dirigente || "",
        ultimaData: territorio.ultimaData || ""
      });
    } else {
      selecionados.push(territorio);
    }
  }

  if (conflitos.length > 0) {
    const descConflitos = conflitos.map(c =>
      c.statusReal === "OCUPADO"
        ? `T-${c.numero} (${c.bairro} - já retirado por ${c.dirigente || "outro dirigente"})`
        : `T-${c.numero} (${c.bairro} - em quarentena de ${CONFIG.DIAS_RECENTE} dias)`
    ).join(", ");
    registrarAuditoria("SOLICITAR_TERRITORIO", usuario.nome, usuario.email, numeros.join(","), "NEGADO_CONCORRENCIA", descConflitos);
    return respostaJson({
      sucesso: false,
      codigo: 409,
      erro: `Indisponível por concorrência ou quarentena: ${descConflitos}. A fila foi atualizada automaticamente.`,
      conflitos: conflitos,
      territorios: todos
    });
  }

  // Regra da Fila Top 5 validada NO SERVIDOR (antes existia só no frontend e podia ser contornada via fetch)
  if (!temPermissao(usuario, "territorios.foraDaFila")) {
    const elegiveis = calcularNumerosElegiveisFila(todos);
    const foraDaFila = selecionados.filter(t => !elegiveis.has(String(t.numero)));
    if (foraDaFila.length > 0) {
      const desc = foraDaFila.map(t => `T-${t.numero}`).join(", ");
      registrarAuditoria("SOLICITAR_TERRITORIO", usuario.nome, usuario.email, numeros.join(","), "NEGADO_FORA_DA_FILA", desc);
      return respostaJson({
        sucesso: false,
        codigo: 409,
        erro: `${desc} não está entre os ${CONFIG.LIMITE_FILA} mais antigos da fila. A fila foi atualizada automaticamente.`,
        territorios: todos
      });
    }

    // Limite opcional de territórios simultâneos por dirigente (ScriptProperty LIMITE_POSSE_POR_PUBLICADOR; 0 = sem limite)
    const limitePosse = Number(lerPropriedade("LIMITE_POSSE_POR_PUBLICADOR", "0")) || 0;
    if (limitePosse > 0) {
      const emPosse = todos.filter(t => t.emMinhaPosse && t.statusReal === "OCUPADO").length;
      if (emPosse + selecionados.length > limitePosse) {
        registrarAuditoria("SOLICITAR_TERRITORIO", usuario.nome, usuario.email, numeros.join(","), "NEGADO_LIMITE_POSSE", `Em posse: ${emPosse}, limite: ${limitePosse}`);
        return respostaJson({
          sucesso: false,
          codigo: 409,
          erro: `Você já está com ${emPosse} território(s). O limite é de ${limitePosse} território(s) simultâneos por dirigente.`
        });
      }
    }
  }

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheetResp = ss.getSheetByName("Respostas");
  const agora = new Date();
  const dataSomente = new Date(agora.getFullYear(), agora.getMonth(), agora.getDate());

  for (const territorio of selecionados) {
    sheetResp.appendRow(sanitizarLinha([
      agora,
      usuario.nome,
      Number(territorio.numero),
      "Solicitar",
      dataSomente,
      usuario.email,
      territorio.tipo || "Cidade",
      "",
      ""
    ], 200));
  }

  SpreadsheetApp.flush();
  const resumoNums = selecionados.map(t => `T-${t.numero}`).join(", ");
  atualizarUltimaAtividadeUsuario(usuario.email, `Solicitou ${resumoNums}`);
  registrarAuditoria("SOLICITAR_TERRITORIO", usuario.nome, usuario.email, selecionados.map(t => t.numero).join(","), "SUCESSO", `Territórios reservados: ${resumoNums}`);

  return respostaJson({
    sucesso: true,
    numerosReservados: selecionados.map(t => t.numero),
    mensagem: selecionados.length === 1
      ? `Território ${selecionados[0].numero} (${selecionados[0].bairro}) reservado com sucesso para ${usuario.nome}!`
      : `${selecionados.length} territórios (${resumoNums}) reservados com sucesso para ${usuario.nome}!`
  });
}

/**
 * Espelha a regra da Fila Top 5 do frontend (App.obterFilaCincoDisponiveis):
 * um território é elegível se estiver entre os 5 mais antigos DISPONÍVEIS em
 * qualquer um dos filtros oferecidos na tela (Geral, Com Prédios, Urbano, Rural).
 * A lista recebida já vem ordenada por antiguidade por listarTodosTerritoriosConsolidados.
 */
/**
 * ============================================================================
 * SPEC 03 — INATIVAR / REATIVAR TERRITÓRIO
 * ============================================================================
 * Aba TerritoriosHistorico (só acréscimo, nunca apagada): o último evento de cada número decide
 * se ele está inativo. Inativação não grava nada em Respostas (não polui o "Meu Histórico").
 */
const ABA_TERRITORIOS_HISTORICO = "TerritoriosHistorico";
const CABECALHO_TERRITORIOS_HISTORICO = ["IdEvento", "DataHora", "Numero", "Acao", "Email", "Nome", "Motivo", "Observacao"];
const MOTIVOS_INATIVACAO = ["FUSAO", "DIVISAO", "AREA_INEXISTENTE", "TRANSFERIDO_OUTRA_CONGREGACAO", "ACESSO_IMPOSSIVEL", "OUTRO"];

function obterAbaTerritoriosHistorico(ss, criar) {
  let sheet = ss.getSheetByName(ABA_TERRITORIOS_HISTORICO);
  if (!sheet && criar) {
    sheet = ss.insertSheet(ABA_TERRITORIOS_HISTORICO);
    sheet.appendRow(CABECALHO_TERRITORIOS_HISTORICO);
  }
  return sheet;
}

/** { numero: { em, motivo, observacao, nome } } dos territórios cujo último evento é INATIVAR. */
function carregarInativacoes(ss) {
  const sheet = obterAbaTerritoriosHistorico(ss, false);
  if (!sheet) return {};
  const dados = sheet.getDataRange().getValues();
  const ultimo = {};
  for (let i = 1; i < dados.length; i++) {
    const num = String(dados[i][2] || "").trim().replace(/^0+/, "");
    const acao = String(dados[i][3] || "").trim().toUpperCase();
    if (!num || (acao !== "INATIVAR" && acao !== "REATIVAR")) continue;
    ultimo[num] = { acao: acao, linha: dados[i] };   // linhas só são acrescentadas: a última vale
  }
  const fuso = Session.getScriptTimeZone();
  const resultado = {};
  for (const num in ultimo) {
    if (ultimo[num].acao !== "INATIVAR") continue;
    const l = ultimo[num].linha;
    const ts = extrairTimestamp(l[1]);
    resultado[num] = {
      em: ts ? Utilities.formatDate(new Date(ts), fuso, "yyyy-MM-dd") : "",
      motivo: String(l[6] || ""),
      observacao: String(l[7] || ""),
      nome: String(l[5] || "")
    };
  }
  return resultado;
}

function registrarEventoTerritorio(ss, num, acao, usuario, motivo, observacao) {
  const sheet = obterAbaTerritoriosHistorico(ss, true);
  sheet.appendRow(sanitizarLinha([
    "TER-" + Utilities.getUuid().slice(0, 8).toUpperCase(),
    new Date(),
    Number(num),
    acao,
    usuario.email,
    usuario.nome,
    motivo || "",
    observacao || ""
  ], 300));
}

/**
 * payload: { numeroTerritorio, motivo, observacao, devolverSeOcupado }.
 * Cartão em campo: 409 com confirmacaoNecessaria; confirmado (devolverSeOcupado), devolve antes (spec 03 / Q2).
 */
function inativarTerritorioTransacional(admin, payload) {
  const num = String((payload && payload.numeroTerritorio) || "").trim().replace(/^0+/, "");
  if (!num || isNaN(Number(num))) return respostaJson({ sucesso: false, codigo: 400, erro: "Número de território inválido." });

  const motivo = String((payload && payload.motivo) || "").toUpperCase().trim();
  if (MOTIVOS_INATIVACAO.indexOf(motivo) === -1) return respostaJson({ sucesso: false, codigo: 400, erro: "Selecione o motivo da inativação." });
  const observacao = String((payload && payload.observacao) || "").trim().replace(/\s+/g, " ").slice(0, 300);
  if (motivo === "OUTRO" && observacao.length < 3) return respostaJson({ sucesso: false, codigo: 400, erro: "Descreva o motivo na observação." });

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const todos = listarTodosTerritoriosConsolidados(admin, { fresco: true });
  const territorio = todos.find(t => String(t.numero) === num);
  if (!territorio) return respostaJson({ sucesso: false, codigo: 404, erro: `O território ${num} não existe na base.` });
  if (territorio.statusReal === "INATIVO") return respostaJson({ sucesso: false, codigo: 409, erro: `O território ${num} já está inativo.` });

  let notaDevolucao = "";
  if (territorio.statusReal === "OCUPADO") {
    if (!(payload && payload.devolverSeOcupado === true)) {
      return respostaJson({
        sucesso: false,
        codigo: 409,
        confirmacaoNecessaria: true,
        dirigente: territorio.dirigente || "",
        erro: `O território ${num} está em campo com ${territorio.dirigente || "um dirigente"}. Confirme para devolver o cartão e inativar.`
      });
    }
    const r = devolverTerritorioTransacional(admin, { numeroTerritorio: num, foiCompleto: false, motivoNaoCompleto: "QUADRAS_FALTANTES" });
    let resposta = null;
    try { resposta = JSON.parse(r.getContent()); } catch (e) {}
    if (!resposta || resposta.sucesso !== true) {
      return respostaJson({ sucesso: false, codigo: 409, erro: "Não foi possível devolver o cartão antes de inativar: " + ((resposta && resposta.erro) || "erro desconhecido") });
    }
    notaDevolucao = ` O cartão que estava com ${territorio.dirigente || "o dirigente"} foi devolvido.`;
  }

  registrarEventoTerritorio(ss, num, "INATIVAR", admin, motivo, observacao);
  SpreadsheetApp.flush();
  registrarAuditoria("TERRITORIO_INATIVAR", admin.nome, admin.email, num, "SUCESSO",
    `Motivo: ${motivo}${observacao ? " | " + observacao : ""}${notaDevolucao ? " | cartão devolvido" : ""}`);
  return respostaJson({
    sucesso: true,
    mensagem: `Território ${num} (${territorio.bairro}) inativado. Ele sai da fila e das contagens.${notaDevolucao}`
  });
}

function reativarTerritorioTransacional(admin, payload) {
  const num = String((payload && payload.numeroTerritorio) || "").trim().replace(/^0+/, "");
  if (!num || isNaN(Number(num))) return respostaJson({ sucesso: false, codigo: 400, erro: "Número de território inválido." });

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const todos = listarTodosTerritoriosConsolidados(admin, { fresco: true });
  const territorio = todos.find(t => String(t.numero) === num);
  if (!territorio) return respostaJson({ sucesso: false, codigo: 404, erro: `O território ${num} não existe na base.` });
  if (territorio.statusReal !== "INATIVO") return respostaJson({ sucesso: false, codigo: 409, erro: `O território ${num} não está inativo.` });

  registrarEventoTerritorio(ss, num, "REATIVAR", admin, "", String((payload && payload.observacao) || "").trim().slice(0, 300));
  SpreadsheetApp.flush();
  registrarAuditoria("TERRITORIO_REATIVAR", admin.nome, admin.email, num, "SUCESSO", "Reativado");
  return respostaJson({ sucesso: true, mensagem: `Território ${num} (${territorio.bairro}) reativado. Ele volta à fila conforme a data da última devolução.` });
}

function calcularNumerosElegiveisFila(todosOrdenados) {
  const limite = CONFIG.LIMITE_FILA;
  const disponiveis = todosOrdenados.filter(t => t.statusReal === "DISPONÍVEL");

  // O frontend usa prédios-semente como fallback quando a aba Predios não tem itens do território
  const numerosComSemente = new Set(PREDIOS_SEMENTE_NORTE.map(r => String(r[1])));
  const temPredios = t => (Array.isArray(t.predios) && t.predios.length > 0) || numerosComSemente.has(String(t.numero));

  const grupos = [
    disponiveis,
    disponiveis.filter(temPredios),
    disponiveis.filter(t => t.tipo === "Cidade"),
    disponiveis.filter(t => t.tipo === "Rural")
  ];

  const elegiveis = new Set();
  for (const g of grupos) {
    g.slice(0, limite).forEach(t => elegiveis.add(String(t.numero)));
  }
  return elegiveis;
}

function devolverTerritorioTransacional(usuario, payload) {
  const numeroRaw = (payload && payload.numeroTerritorio !== undefined) ? payload.numeroTerritorio : payload;
  const num = String(numeroRaw || "").trim().replace(/^0+/, "");
  if (!num || isNaN(Number(num))) {
    return respostaJson({ sucesso: false, codigo: 400, erro: "Número de território inválido." });
  }

  const foiCompleto = (payload && typeof payload.foiCompleto === "boolean") ? payload.foiCompleto : true;
  const motivoRaw = String((payload && (payload.motivoNaoCompleto || payload.observacao)) || "").toUpperCase().trim();
  const MOTIVOS_PERMITIDOS = ["QUADRAS_FALTANTES", "PREDIOS_NAO_TRABALHADOS", "NAO_INICIADO"];

  if (!foiCompleto && MOTIVOS_PERMITIDOS.indexOf(motivoRaw) === -1) {
    return respostaJson({
      sucesso: false,
      codigo: 400,
      erro: "Selecione um motivo válido para a devolução parcial ou não iniciada."
    });
  }

  // Decisão transacional: sempre sobre leitura nova da planilha, nunca do cache
  const todos = listarTodosTerritoriosConsolidados(usuario, { fresco: true });
  const territorio = todos.find(t => String(t.numero) === num);

  if (!territorio) {
    return respostaJson({ sucesso: false, codigo: 404, erro: `O território ${num} não existe na base.` });
  }

  if (territorio.statusReal !== "OCUPADO") {
    registrarAuditoria("DEVOLVER_TERRITORIO", usuario.nome, usuario.email, num, "NEGADO", "Território já consta como devolvido");
    return respostaJson({
      sucesso: false,
      codigo: 409,
      erro: `O território ${num} não consta como ocupado no momento.`
    });
  }

  if (!territorio.emMinhaPosse && !temPermissao(usuario, "territorios.devolverAlheio")) {
    registrarAuditoria("DEVOLVER_TERRITORIO_ALHEIO", usuario.nome, usuario.email, num, "NEGADO", `Pertence a ${territorio.dirigente}`);
    return respostaJson({
      sucesso: false,
      codigo: 403,
      erro: `Operação negada: o território ${num} consta em posse de ${territorio.dirigente}. Apenas o próprio dirigente, um Supervisor ou um Administrador pode devolvê-lo.`
    });
  }

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheetResp = ss.getSheetByName("Respostas");
  const agora = new Date();
  const dataSomente = new Date(agora.getFullYear(), agora.getMonth(), agora.getDate());

  // Regra "Não Iniciado": cancela a solicitação aberta sem gerar data de início nem de conclusão,
  // retornando imediatamente à fila como DISPONÍVEL com sua antiguidade original preservada.
  if (!foiCompleto && motivoRaw === "NAO_INICIADO") {
    const linhaSolicitacaoAberta = localizarLinhaSolicitacaoAberta(sheetResp.getDataRange().getValues(), num);

    if (linhaSolicitacaoAberta > 0) {
      sheetResp.getRange(linhaSolicitacaoAberta, 4).setValue("Cancelado_NaoIniciado");
      sheetResp.getRange(linhaSolicitacaoAberta, 9).setValue("NAO_INICIADO");
    }

    encerrarProgressoNaDevolucao(ss, num);
    SpreadsheetApp.flush();
    atualizarUltimaAtividadeUsuario(usuario.email, `Devolveu T-${num} (Não Iniciado)`);
    registrarAuditoria("DEVOLVER_NAO_INICIADO", usuario.nome, usuario.email, num, "SUCESSO", "Retornou para a fila como DISPONÍVEL sem datas de início/conclusão");

    return respostaJson({
      sucesso: true,
      statusRetorno: "DISPONÍVEL",
      mensagem: `O território ${num} (${territorio.bairro}) retornou imediatamente para a fila de disponíveis (Não Iniciado).`
    });
  }

  const tagFechada = foiCompleto ? "COMPLETO" : motivoRaw;
  sheetResp.appendRow(sanitizarLinha([
    agora,
    usuario.nome,
    Number(num),
    "Devolver",
    dataSomente,
    usuario.email,
    territorio.tipo || "Cidade",
    "",
    tagFechada
  ], 200));

  const progresso = encerrarProgressoNaDevolucao(ss, num);
  SpreadsheetApp.flush();
  atualizarUltimaAtividadeUsuario(usuario.email, `Devolveu T-${num} (${tagFechada})`);
  registrarAuditoria("DEVOLVER_TERRITORIO", usuario.nome, usuario.email, num, "SUCESSO", `Tag: ${tagFechada} | Devolvido por ${usuario.email} | Prédios: ${progresso.prediosConcluidos}/${progresso.totalPredios}`);

  let notaPredios = "";
  if (progresso.totalPredios > 0) {
    notaPredios = progresso.cicloPrediosCompleto
      ? " Todos os prédios foram trabalhados: o histórico de prédios foi zerado para o próximo ciclo."
      : ` O histórico de prédios/apartamentos foi mantido (${progresso.prediosConcluidos}/${progresso.totalPredios} prédios concluídos) para quem pegar o cartão em seguida.`;
  }

  return respostaJson({
    sucesso: true,
    statusRetorno: "RECENTE",
    cicloPrediosCompleto: progresso.cicloPrediosCompleto,
    mensagem: `Devolução do território ${num} (${territorio.bairro}) registrada como concluída! O cartão entrou no ciclo de descanso de ${CONFIG.DIAS_RECENTE} dias.${notaPredios}`
  });
}

/**
 * Linha (1-based) da solicitação em aberto do território na aba Respostas: o "Solicitar" mais
 * recente pelo carimbo (mesma ordenação da consolidação). -1 se não houver.
 */
function localizarLinhaSolicitacaoAberta(dadosResp, num) {
  let linha = -1;
  let maxTs = -1;
  for (let i = dadosResp.length - 1; i >= 1; i--) {
    const nLinha = String(dadosResp[i][2] || "").trim().replace(/^0+/, "");
    const acaoLinha = String(dadosResp[i][3] || "").trim();
    if (nLinha === num && acaoLinha === "Solicitar") {
      const tsLinha = extrairTimestamp(dadosResp[i][0]) || extrairTimestamp(dadosResp[i][4]) || i;
      if (tsLinha >= maxTs) {
        maxTs = tsLinha;
        linha = i + 1;
      }
    }
  }
  return linha;
}

function normalizarNumeroTerritorio(valor) {
  const num = String(valor === undefined || valor === null ? "" : valor).trim().replace(/^0+/, "");
  return num && !isNaN(Number(num)) ? num : "";
}

/** Dirigente de destino de uma designação/transferência: precisa estar ATIVO na whitelist. */
function obterDirigenteDestino(emailRaw) {
  const email = String(emailRaw || "").toLowerCase().trim();
  if (!email) return { erro: "Selecione o dirigente." };
  const dirigente = buscarUsuarioAutorizado(email);
  if (!dirigente) return { erro: `O e-mail ${email} não está cadastrado na whitelist de usuários.` };
  if (dirigente.status !== "ATIVO") return { erro: `${dirigente.nome || email} está INATIVO na whitelist.` };
  if (!dirigente.nome) return { erro: `Cadastre o nome de ${email} na whitelist antes de designar territórios.` };
  return { dirigente: dirigente };
}

function formatarIsoBr(iso) {
  const p = String(iso || "").split("-");
  return p.length === 3 ? `${p[2]}/${p[1]}/${p[0]}` : String(iso || "");
}

/**
 * ADMIN designa um cartão a um dirigente, fora da fila (vale também para cartão em descanso),
 * com a data de início do trabalho informada. Grava um "Solicitar" com carimbo de agora (ordena
 * como o último movimento) e a data de início na coluna de controle (usada como data de designação).
 * payload: { numeroTerritorio, emailDirigente, dataInicio: "yyyy-MM-dd" }
 */
function designarTerritorioAdminTransacional(admin, payload) {
  const num = normalizarNumeroTerritorio(payload && payload.numeroTerritorio);
  if (!num) return respostaJson({ sucesso: false, codigo: 400, erro: "Número de território inválido." });

  const dataInicio = String((payload && payload.dataInicio) || "").trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dataInicio);
  const dataInicioDate = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
  if (!dataInicioDate || isNaN(dataInicioDate.getTime()) ||
      dataInicioDate.getFullYear() !== Number(m[1]) || dataInicioDate.getMonth() !== Number(m[2]) - 1 || dataInicioDate.getDate() !== Number(m[3])) {
    return respostaJson({ sucesso: false, codigo: 400, erro: "Informe uma data de início válida." });
  }
  const hojeIso = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd");
  if (dataInicio > hojeIso) {
    return respostaJson({ sucesso: false, codigo: 400, erro: "A data de início não pode ser no futuro." });
  }

  const destino = obterDirigenteDestino(payload && payload.emailDirigente);
  if (destino.erro) return respostaJson({ sucesso: false, codigo: 400, erro: destino.erro });
  const dirigente = destino.dirigente;

  // Decisão transacional: sempre sobre leitura nova da planilha, nunca do cache
  const todos = listarTodosTerritoriosConsolidados(admin, { fresco: true });
  const territorio = todos.find(t => String(t.numero) === num);
  if (!territorio) {
    return respostaJson({ sucesso: false, codigo: 404, erro: `O território ${num} não existe na base.` });
  }
  if (territorio.statusReal === "INATIVO") {
    return respostaJson({ sucesso: false, codigo: 409, erro: `O território ${num} está inativo. Reative-o antes de designar.` });
  }
  if (territorio.statusReal === "OCUPADO") {
    registrarAuditoria("ADMIN_DESIGNAR_TERRITORIO", admin.nome, admin.email, num, "NEGADO", `Já está com ${territorio.dirigente}`);
    return respostaJson({
      sucesso: false,
      codigo: 409,
      erro: `O território ${num} já está com ${territorio.dirigente || "outro dirigente"}. Use "Transferir" para trocar o dirigente.`,
      territorios: todos
    });
  }
  // O início não pode ser anterior à última devolução: o ciclo novo ficaria sobreposto ao anterior
  if (territorio.ultimaAcao === "Devolver" && territorio.ultimaData && dataInicio < territorio.ultimaData) {
    return respostaJson({
      sucesso: false,
      codigo: 400,
      erro: `A data de início não pode ser anterior à última devolução do território ${num} (${formatarIsoBr(territorio.ultimaData)}).`
    });
  }

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheetResp = ss.getSheetByName("Respostas");
  sheetResp.appendRow(sanitizarLinha([
    new Date(),
    dirigente.nome,
    Number(num),
    "Solicitar",
    dataInicioDate,
    dirigente.email,
    territorio.tipo || "Cidade",
    "",
    "DESIGNADO_ADMIN"
  ], 200));

  SpreadsheetApp.flush();
  const estavaEmDescanso = territorio.statusReal === "RECENTE";
  atualizarUltimaAtividadeUsuario(dirigente.email, `Recebeu T-${num} (designado por ${admin.nome})`);
  registrarAuditoria("ADMIN_DESIGNAR_TERRITORIO", admin.nome, admin.email, num, "SUCESSO",
    `Designado a ${dirigente.nome} (${dirigente.email}) com início em ${formatarIsoBr(dataInicio)}${estavaEmDescanso ? " | cartão estava em descanso" : ""}`);

  return respostaJson({
    sucesso: true,
    mensagem: `Território ${num} (${territorio.bairro}) designado a ${dirigente.nome} com início em ${formatarIsoBr(dataInicio)}.`
  });
}

/**
 * ADMIN transfere um cartão em campo para outro dirigente sem mexer na data de início.
 * A solicitação em aberto vira "Transferido" (fica no histórico de quem estava com o cartão e sai
 * da consolidação) e uma nova "Solicitar" é gravada para o novo dirigente com a MESMA data de
 * controle. O progresso em campo (quadras, prédios, casas) é do território e segue com ele.
 * payload: { numeroTerritorio, emailDirigente }
 */
function transferirTerritorioAdminTransacional(admin, payload) {
  const num = normalizarNumeroTerritorio(payload && payload.numeroTerritorio);
  if (!num) return respostaJson({ sucesso: false, codigo: 400, erro: "Número de território inválido." });

  const destino = obterDirigenteDestino(payload && payload.emailDirigente);
  if (destino.erro) return respostaJson({ sucesso: false, codigo: 400, erro: destino.erro });
  const novo = destino.dirigente;

  const todos = listarTodosTerritoriosConsolidados(admin, { fresco: true });
  const territorio = todos.find(t => String(t.numero) === num);
  if (!territorio) {
    return respostaJson({ sucesso: false, codigo: 404, erro: `O território ${num} não existe na base.` });
  }
  if (territorio.statusReal !== "OCUPADO") {
    return respostaJson({
      sucesso: false,
      codigo: 409,
      erro: `O território ${num} não está em campo. Use "Designar" para entregá-lo a um dirigente.`,
      territorios: todos
    });
  }
  const emailAtual = String(territorio.emailDirigente || "").toLowerCase();
  const mesmoDirigente = emailAtual
    ? emailAtual === novo.email
    : String(territorio.dirigente || "").toLowerCase() === novo.nome.toLowerCase();
  if (mesmoDirigente) {
    return respostaJson({ sucesso: false, codigo: 400, erro: `O território ${num} já está com ${novo.nome}.` });
  }

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheetResp = ss.getSheetByName("Respostas");
  const dadosResp = sheetResp.getDataRange().getValues();
  const linha = localizarLinhaSolicitacaoAberta(dadosResp, num);
  if (linha < 0) {
    return respostaJson({ sucesso: false, codigo: 409, erro: `Não foi encontrada a solicitação em aberto do território ${num}.` });
  }
  const original = dadosResp[linha - 1];
  // Data de início preservada: a mesma célula de controle (ou o carimbo, em linhas antigas sem ela)
  const dataInicioOriginal = original[4] || original[0];
  const anterior = String(original[1] || territorio.dirigente || "").trim();

  sheetResp.getRange(linha, 4).setValue("Transferido");
  sheetResp.getRange(linha, 9).setValue("TRANSFERIDO");
  sheetResp.appendRow(sanitizarLinha([
    new Date(),
    novo.nome,
    Number(num),
    "Solicitar",
    dataInicioOriginal,
    novo.email,
    String(original[6] || territorio.tipo || "Cidade"),
    "",
    "TRANSFERIDO"
  ], 200));

  SpreadsheetApp.flush();
  atualizarUltimaAtividadeUsuario(novo.email, `Recebeu T-${num} por transferência (de ${anterior})`);
  registrarAuditoria("ADMIN_TRANSFERIR_TERRITORIO", admin.nome, admin.email, num, "SUCESSO",
    `De ${anterior}${emailAtual ? ` (${emailAtual})` : ""} para ${novo.nome} (${novo.email}) | início mantido em ${formatarIsoBr(territorio.ultimaData)}`);

  return respostaJson({
    sucesso: true,
    mensagem: `Território ${num} (${territorio.bairro}) transferido de ${anterior} para ${novo.nome}. Início do trabalho mantido em ${formatarIsoBr(territorio.ultimaData)}.`
  });
}

/**
 * ============================================================================
 * HISTÓRICO, ADMINISTRAÇÃO DE USUÁRIOS, AUDITORIA E LEMBRETES
 * ============================================================================
 */
/**
 * O e-mail de quem movimentou o território só sai para quem pode ver e-mails (usuarios.verEmail,
 * hoje só ADMIN), a mesma regra da projeção dos territórios e da auditoria.
 */
function projetarHistoricoParaPerfil(usuario, lista) {
  if (temPermissao(usuario, "usuarios.verEmail")) return lista;
  return lista.map(item => Object.assign({}, item, { email: "" }));
}

function listarHistoricoMovimentacoes(usuario, todosOsUsuarios) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheetResp = ss.getSheetByName("Respostas");
  if (!sheetResp) return [];

  const dados = sheetResp.getDataRange().getValues();
  const lista = [];

  for (let i = 1; i < dados.length; i++) {
    const carimboRaw = dados[i][0];
    const nome = String(dados[i][1] || "").trim();
    const num = String(dados[i][2] || "").trim().replace(/^0+/, "");
    const acao = String(dados[i][3] || "").trim();
    const dataControleRaw = dados[i][4];
    const email = String(dados[i][5] || "").toLowerCase().trim();
    const tipo = String(dados[i][6] || "Cidade").trim();

    if (!num || !acao) continue;

    const pertenceAoUsuario =
      email === usuario.email ||
      (!email && nome.toLowerCase() === usuario.nome.toLowerCase());

    if (todosOsUsuarios || pertenceAoUsuario) {
      const ts = extrairTimestamp(carimboRaw) || extrairTimestamp(dataControleRaw) || 0;
      lista.push({
        timestamp: ts,
        dataFormatada: ts ? Utilities.formatDate(new Date(ts), Session.getScriptTimeZone(), "dd/MM/yyyy HH:mm") : "-",
        dirigente: nome,
        email: email,
        numeroTerritorio: Number(num),
        acao: acao,
        tipo: tipo
      });
    }
  }

  lista.sort((a, b) => b.timestamp - a.timestamp);
  return lista;
}

/**
 * Filtra os ciclos de trabalho de todos os territórios dentro de um Ano de Serviço (01/09/AAAA a 31/08/AAAA+1)
 */
function gerarDadosRelatorioAnoServico(usuario, anoInicioParam) {
  const hoje = new Date();
  const anoPadrao = (hoje.getMonth() + 1) >= 9 ? hoje.getFullYear() : hoje.getFullYear() - 1;
  const anoInicio = Number(anoInicioParam) || anoPadrao;
  const anoFim = anoInicio + 1;

  const dataInicioIso = `${anoInicio}-09-01`;
  const dataFimIso = `${anoFim}-08-31`;

  const territorios = listarTodosTerritoriosConsolidados(usuario)
    .sort((a, b) => Number(a.numero) - Number(b.numero));

  const itens = territorios.map(t => {
    const ciclosPeriodo = (t.ciclos || []).filter(c => {
      const desig = c.dataDesignacao || "";
      const concl = c.dataConclusao || "";
      const desigNoPeriodo = desig >= dataInicioIso && desig <= dataFimIso;
      const conclNoPeriodo = concl >= dataInicioIso && concl <= dataFimIso;
      const atravessaPeriodo = desig && desig < dataInicioIso && (!concl || concl >= dataInicioIso);
      return desigNoPeriodo || conclNoPeriodo || atravessaPeriodo;
    });

    return {
      numero: t.numero,
      bairro: t.bairro,
      tipo: t.tipo,
      statusAtual: t.statusReal,
      dirigenteAtual: t.dirigente,
      ultimaData: t.ultimaData,
      inativo: t.statusReal === "INATIVO",
      ciclos: ciclosPeriodo
    };
  }).filter(t => !t.inativo || t.ciclos.length > 0);

  return {
    anoInicio: anoInicio,
    anoFim: anoFim,
    periodoFormatado: `01/09/${anoInicio} a 31/08/${anoFim}`,
    territorios: itens
  };
}

function obterIndicadoresAdmin(usuarioAdmin) {
  const territorios = listarTodosTerritoriosConsolidados(usuarioAdmin);
  const ocupados = territorios.filter(t => t.statusReal === "OCUPADO");
  const disponiveis = territorios.filter(t => t.statusReal === "DISPONÍVEL");
  const recentes = territorios.filter(t => t.statusReal === "RECENTE");

  return {
    totalTerritorios: territorios.length,
    totalOcupados: ocupados.length,
    totalDisponiveis: disponiveis.length,
    totalRecentes: recentes.length,
    ocupadosPorDirigente: ocupados
  };
}

/** Quantos ADMIN ativos restam na aba Usuarios, desconsiderando o e-mail informado. */
function contarAdminsAtivos(dados, exceto) {
  let n = 0;
  for (let i = 1; i < dados.length; i++) {
    const email = String(dados[i][2] || "").toLowerCase().trim();
    if (!email || email === exceto) continue;
    if (normalizarPerfil(dados[i][3]) === "ADMIN" && String(dados[i][4] || "ATIVO").toUpperCase().trim() === "ATIVO") n++;
  }
  return n;
}

function listarTodosUsuariosAdmin() {
  inicializarAbasSegurancaSeNecessario();
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName("Usuarios");
  const dados = sheet.getDataRange().getValues();
  const usuarios = [];

  for (let i = 1; i < dados.length; i++) {
    if (!dados[i][2]) continue;
    usuarios.push({
      id: String(dados[i][0] || ""),
      nome: String(dados[i][1] || ""),
      email: String(dados[i][2] || "").toLowerCase().trim(),
      perfil: normalizarPerfil(dados[i][3]),
      status: String(dados[i][4] || "ATIVO").toUpperCase().trim(),
      criadoEm: dados[i][5] ? String(dados[i][5]) : "",
      ultimoAcesso: dados[i][7] ? String(dados[i][7]) : "",
      ultimaAtividade: String(dados[i][8] || "")
    });
  }
  return usuarios;
}

function salvarOuAlterarUsuarioAdmin(adminExecutor, dadosUsuario) {
  if (!dadosUsuario || !dadosUsuario.email || !dadosUsuario.nome) {
    return respostaJson({ sucesso: false, codigo: 400, erro: "Nome e E-mail são obrigatórios." });
  }

  const emailAlvo = String(dadosUsuario.email).toLowerCase().trim();
  const nomeAlvo = String(dadosUsuario.nome).trim().replace(/\s+/g, " ");

  if (emailAlvo.length > 254 || !/^[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}$/.test(emailAlvo)) {
    return respostaJson({ sucesso: false, codigo: 400, erro: "Informe um e-mail válido." });
  }
  if (nomeAlvo.length < 3 || nomeAlvo.length > 80 || /[<>]/.test(nomeAlvo) || /^[=+\-@]/.test(nomeAlvo)) {
    return respostaJson({ sucesso: false, codigo: 400, erro: "O nome deve ter entre 3 e 80 caracteres, sem os símbolos < > e sem iniciar com = + - @." });
  }
  const perfilAlvo = normalizarPerfil(dadosUsuario.perfil);
  const statusAlvo = String(dadosUsuario.status || "ATIVO").toUpperCase().trim() === "INATIVO" ? "INATIVO" : "ATIVO";
  const forcar = dadosUsuario.forcar === true;

  // Impede que o administrador remova o próprio acesso acidentalmente
  if (emailAlvo === adminExecutor.email && (statusAlvo !== "ATIVO" || perfilAlvo !== "ADMIN")) {
    return respostaJson({ sucesso: false, codigo: 400, erro: "Você não pode remover seu próprio acesso de Administrador ativo." });
  }

  inicializarAbasSegurancaSeNecessario();
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName("Usuarios");
  const dados = sheet.getDataRange().getValues();

  for (let i = 1; i < dados.length; i++) {
    const emailLinha = String(dados[i][2] || "").toLowerCase().trim();
    if (emailLinha === emailAlvo) {
      const perfilAntes = normalizarPerfil(dados[i][3]);
      const statusAntes = String(dados[i][4] || "ATIVO").toUpperCase().trim();
      const perdeAdmin = perfilAntes === "ADMIN" && statusAntes === "ATIVO" && (perfilAlvo !== "ADMIN" || statusAlvo !== "ATIVO");

      // Spec 02 / Q8: o admin raiz é intocável e sempre resta ao menos 1 ADMIN ativo
      const raiz = String(CONFIG.ADMIN_ROOT_EMAIL || "").toLowerCase().trim();
      if (perdeAdmin && emailAlvo === raiz) {
        return respostaJson({ sucesso: false, codigo: 400, erro: "O administrador principal do sistema não pode ser rebaixado nem inativado." });
      }
      if (perdeAdmin && contarAdminsAtivos(dados, emailAlvo) === 0) {
        return respostaJson({ sucesso: false, codigo: 400, erro: "É preciso manter pelo menos um Administrador ativo." });
      }

      // Spec 02 / Q9: inativar quem está com cartões em campo exige confirmação; confirmado, devolve
      const devolvidos = [];
      if (statusAntes === "ATIVO" && statusAlvo === "INATIVO") {
        const emCampo = listarTodosTerritoriosConsolidados(adminExecutor, { fresco: true })
          .filter(t => t.statusReal === "OCUPADO" && String(t.emailDirigente || "").toLowerCase() === emailAlvo);
        if (emCampo.length && !forcar) {
          return respostaJson({
            sucesso: false,
            codigo: 409,
            confirmacaoNecessaria: true,
            territorios: emCampo.map(t => ({ numero: t.numero, bairro: t.bairro })),
            erro: `${nomeAlvo} está com ${emCampo.length} cartão(ões) em campo (${emCampo.map(t => "T-" + t.numero).join(", ")}). Confirme para inativar e devolver esses cartões.`
          });
        }
        for (const t of emCampo) {
          const r = devolverTerritorioTransacional(adminExecutor, { numeroTerritorio: t.numero, foiCompleto: false, motivoNaoCompleto: "QUADRAS_FALTANTES" });
          let ok = false;
          try { ok = JSON.parse(r.getContent()).sucesso === true; } catch (e) {}
          if (ok) devolvidos.push("T-" + t.numero);
          registrarAuditoria("DEVOLVER_POR_INATIVACAO", adminExecutor.nome, adminExecutor.email, t.numero, ok ? "SUCESSO" : "ERRO", `Usuário inativado: ${emailAlvo}`);
        }
      }

      sheet.getRange(i + 1, 2).setValue(sanitizarCelula(nomeAlvo, 80));
      sheet.getRange(i + 1, 4).setValue(perfilAlvo);
      sheet.getRange(i + 1, 5).setValue(statusAlvo);
      SpreadsheetApp.flush();

      if (statusAlvo === "ATIVO" && liberarEmailBlacklist(emailAlvo, adminExecutor.email)) {
        registrarAuditoria("BLACKLIST_LIBERADO", adminExecutor.nome, adminExecutor.email, "-", "SUCESSO", `Alvo: ${emailAlvo}`);
      }
      registrarAuditoria("ALTERAR_USUARIO", adminExecutor.nome, adminExecutor.email, "-", "SUCESSO",
        `Alvo: ${emailAlvo} | Perfil ${perfilAntes}→${perfilAlvo} | Status ${statusAntes}→${statusAlvo}${devolvidos.length ? " | Devolvidos: " + devolvidos.join(", ") : ""}`);
      return respostaJson({
        sucesso: true,
        devolvidos: devolvidos,
        mensagem: `Usuário ${nomeAlvo} (${emailAlvo}) atualizado com sucesso.${devolvidos.length ? " Cartões devolvidos: " + devolvidos.join(", ") + "." : ""}`
      });
    }
  }

  // Id = maior número existente + 1 (evita repetição quando linhas são apagadas manualmente)
  let maiorId = 0;
  for (let i = 1; i < dados.length; i++) {
    const m = String(dados[i][0] || "").match(/^USR-(\d+)$/);
    if (m) maiorId = Math.max(maiorId, Number(m[1]));
  }
  const novoId = "USR-" + String(maiorId + 1).padStart(3, "0");
  sheet.appendRow(sanitizarLinha([
    novoId,
    nomeAlvo,
    emailAlvo,
    perfilAlvo,
    statusAlvo,
    new Date(),
    adminExecutor.email,
    "",
    ""
  ], 254));
  SpreadsheetApp.flush();

  // Pessoa que tentou entrar antes de ser cadastrada pode ter caído na Blacklist: o cadastro libera
  if (statusAlvo === "ATIVO" && liberarEmailBlacklist(emailAlvo, adminExecutor.email)) {
    registrarAuditoria("BLACKLIST_LIBERADO", adminExecutor.nome, adminExecutor.email, "-", "SUCESSO", `Alvo: ${emailAlvo}`);
  }

  registrarAuditoria("CRIAR_USUARIO", adminExecutor.nome, adminExecutor.email, "-", "SUCESSO", `Novo: ${emailAlvo} (${perfilAlvo})`);
  return respostaJson({ sucesso: true, mensagem: `Usuário ${nomeAlvo} cadastrado na Whitelist com sucesso!` });
}

/** Ações de auditoria que dizem respeito a cartões (visão do SUPERVISOR). */
const REGEX_AUDITORIA_TERRITORIOS = /TERRITORIO|DEVOLVER|SOLICITAR|DESIGNAR|TRANSFERIR|PREDIO|QUADRA|PONTO/;
const REGEX_EMAIL = /[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/g;

/**
 * soTerritorios = true (SUPERVISOR): só ações de cartões, sem e-mails (coluna vazia e e-mails
 * mascarados no texto dos detalhes) — spec 02 / Q2 e Q4.
 */
function listarAuditoriaAdmin(limite, soTerritorios) {
  inicializarAbasSegurancaSeNecessario();
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName("Auditoria");
  const dados = sheet.getDataRange().getValues();
  const logs = [];

  for (let i = dados.length - 1; i >= 1 && logs.length < (limite || 100); i--) {
    const acao = String(dados[i][4] || "");
    if (soTerritorios && !REGEX_AUDITORIA_TERRITORIOS.test(acao)) continue;
    const detalhes = String(dados[i][7] || "");
    logs.push({
      idOperacao: String(dados[i][0] || ""),
      dataHora: dados[i][1] ? Utilities.formatDate(new Date(dados[i][1]), Session.getScriptTimeZone(), "dd/MM/yyyy HH:mm:ss") : "",
      usuario: String(dados[i][2] || ""),
      email: soTerritorios ? "" : String(dados[i][3] || ""),
      acao: acao,
      territorio: String(dados[i][5] || ""),
      resultado: String(dados[i][6] || ""),
      detalhes: soTerritorios ? detalhes.replace(REGEX_EMAIL, "[e-mail]") : detalhes
    });
  }
  return logs;
}

function registrarAuditoria(acao, nomeUsuario, emailUsuario, territorio, resultado, detalhes) {
  const inicio = Date.now();
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    let sheet = ss.getSheetByName("Auditoria");
    if (!sheet) {
      sheet = ss.insertSheet("Auditoria");
      sheet.appendRow(["IdOperacao", "DataHora", "Usuario", "Email", "Acao", "Territorio", "Resultado", "Detalhes"]);
    }
    sheet.appendRow(sanitizarLinha([
      "AUD-" + Utilities.getUuid().slice(0, 8).toUpperCase(),
      new Date(),
      nomeUsuario || "-",
      emailUsuario || "-",
      acao,
      territorio || "-",
      resultado || "INFO",
      detalhes || ""
    ], 500));
  } catch (e) {
    Logger.log("Falha ao gravar auditoria: " + e.message);
  } finally {
    medirEtapa("auditoria", Date.now() - inicio);
  }
}

/**
 * Disparo de Lembretes Consolidados por E-mail (Acionável pelo Painel Admin ou Trigger)
 */
function enviarLembretesTerritorios() {
  return dispararLembretesPorEmail({ nome: "Gatilho Automático", email: "sistema@interno", perfil: "ADMIN" });
}

function dispararLembretesPorEmail(executor) {
  const territorios = listarTodosTerritoriosConsolidados({ nome: "Admin", email: CONFIG.ADMIN_ROOT_EMAIL, perfil: "ADMIN" });
  const ocupados = territorios.filter(t => t.statusReal === "OCUPADO");

  const lembretesPorEmail = {};
  for (const t of ocupados) {
    const email = t.emailDirigente;
    if (!email) continue;

    if (!lembretesPorEmail[email]) {
      const primeiroNome = String(t.dirigente || "Irmão").split(" ")[0];
      lembretesPorEmail[email] = { nome: primeiroNome, territorios: [] };
    }
    lembretesPorEmail[email].territorios.push(t);
  }

  const arquivosPasta = [];
  try {
    const pasta = DriveApp.getFolderById(CONFIG.ID_PASTA_MAPAS);
    const iter = pasta.getFiles();
    while (iter.hasNext()) {
      const arq = iter.next();
      arquivosPasta.push({ nome: arq.getName(), file: arq });
    }
  } catch (e) {
    Logger.log("Aviso: Pasta do Drive não acessível no momento: " + e.message);
  }

  let enviados = 0;
  const destinatarios = [];

  for (const email in lembretesPorEmail) {
    const dados = lembretesPorEmail[email];
    const anexos = [];
    const linhasTexto = [];

    dados.territorios.sort((a, b) => a.numero - b.numero);

    for (const t of dados.territorios) {
      linhasTexto.push(`📌 Território ${t.numero} — ${t.bairro} (${t.tipo})`);
      const numLimpo = String(t.numero);
      const numPad = numLimpo.padStart(2, "0");
      const regex = new RegExp(`(^|[\\s_\\-])${numLimpo}(\\.pdf)$|(^|[\\s_\\-])${numPad}(\\.pdf)$`, "i");
      const pdf = arquivosPasta.find(a => regex.test(a.nome));
      if (pdf) {
        try { anexos.push(pdf.file.getAs(MimeType.PDF)); } catch (err) {}
      }
    }

    const corpo =
      `Olá, ${dados.nome}!\n\n` +
      `Consta em nosso sistema que você está com o(s) seguinte(s) território(s):\n\n` +
      `${linhasTexto.join("\n")}\n\n` +
      `Caso já tenha finalizado o trabalho, por favor, realize a devolução pelo aplicativo PWA.\n\n` +
      `Bom trabalho!`;

    try {
      MailApp.sendEmail({
        to: email,
        subject: "Lembrete: Cartões de Território em sua posse",
        body: corpo,
        attachments: anexos
      });
      enviados++;
      destinatarios.push({ email: email, qtdTerritorios: dados.territorios.length });
    } catch (e) {
      Logger.log(`Erro ao enviar e-mail para ${email}: ${e.message}`);
    }
  }

  registrarAuditoria("DISPARAR_LEMBRETES", executor.nome, executor.email, "-", "SUCESSO", `Enviados: ${enviados} e-mails`);
  return { enviados: enviados, destinatarios: destinatarios };
}

/**
 * Utilitários de Data e Resposta HTTP JSON
 */
function extrairTimestamp(valor) {
  if (!valor) return 0;
  if (Object.prototype.toString.call(valor) === "[object Date]") {
    return isNaN(valor.getTime()) ? 0 : valor.getTime();
  }
  const str = String(valor).trim();
  if (!str) return 0;

  const matchBR = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/);
  if (matchBR) {
    return new Date(
      parseInt(matchBR[3], 10),
      parseInt(matchBR[2], 10) - 1,
      parseInt(matchBR[1], 10),
      parseInt(matchBR[4] || "0", 10),
      parseInt(matchBR[5] || "0", 10),
      parseInt(matchBR[6] || "0", 10)
    ).getTime();
  }

  const parsed = new Date(str);
  return isNaN(parsed.getTime()) ? 0 : parsed.getTime();
}

/**
 * ============================================================================
 * CARTÃO COMPARTILHADO POR LINK (sem login)
 * ============================================================================
 * Quem está com o cartão (ou ADMIN/SUPERVISOR) gera um link cartao.html#c=<token>.
 * Quem recebe vê só o cartão: número, bairro, tipo, limite, vizinhos, quadras e a lista de
 * prédios (nome e endereço). Nada de dirigente, histórico, interfone ou casas do interior.
 *
 * Token = "<numero>.<expiração em segundos, base 36>.<HMAC-SHA256 truncado>", assinado com a
 * ScriptProperty SEGREDO_LINK_CARTAO (criada sozinha no primeiro uso). Fica no #hash da URL,
 * então não vai para logs de servidor nem para o Referer.
 * - Validade: LINK_CARTAO_DIAS (ScriptProperty, padrão 30 dias).
 * - Território inativado: o link para de funcionar.
 * - Revogar TODOS os links já enviados: rodar revogarLinksCartao() no editor.
 */
const LINK_CARTAO_DIAS_PADRAO = 30;
const LINK_CARTAO_PUBLICO_LIMITE_MIN = 120;   // aberturas por minuto (todas as pessoas juntas)
const TAMANHO_ASSINATURA_LINK = 22;           // 22 caracteres base64url ≈ 132 bits

function obterSegredoLinkCartao() {
  const props = PropertiesService.getScriptProperties();
  let segredo = props.getProperty("SEGREDO_LINK_CARTAO");
  if (segredo) return segredo;
  const lock = LockService.getScriptLock();
  const travou = lock.tryLock(5000);
  try {
    segredo = props.getProperty("SEGREDO_LINK_CARTAO");
    if (!segredo) {
      segredo = Utilities.getUuid() + Utilities.getUuid();
      props.setProperty("SEGREDO_LINK_CARTAO", segredo);
    }
    return segredo;
  } finally {
    if (travou) lock.releaseLock();
  }
}

/** Invalida todos os links de cartão já compartilhados (troca o segredo). Rodar no editor. */
function revogarLinksCartao() {
  PropertiesService.getScriptProperties().setProperty("SEGREDO_LINK_CARTAO", Utilities.getUuid() + Utilities.getUuid());
  registrarAuditoria("LINK_CARTAO_REVOGADOS", "Sistema", "-", "-", "SUCESSO", "Todos os links de cartão compartilhados foram invalidados");
}

function assinarLinkCartao(num, expiraEmSegBase36) {
  const bytes = Utilities.computeHmacSha256Signature("cartao|" + num + "|" + expiraEmSegBase36, obterSegredoLinkCartao());
  return Utilities.base64EncodeWebSafe(bytes).replace(/=+$/, "").slice(0, TAMANHO_ASSINATURA_LINK);
}

/** Devolve o número do território se o token for autêntico e estiver no prazo; senão "". */
function validarTokenLinkCartao(token) {
  const m = /^(\d{1,4})\.([0-9a-z]{1,10})\.([A-Za-z0-9_-]{22})$/.exec(String(token || "").trim());
  if (!m) return "";
  const num = normalizarNumeroTerritorio(m[1]);
  if (!num) return "";
  if (!compararSeguro(assinarLinkCartao(num, m[2]), m[3])) return "";
  const expiraEmMs = parseInt(m[2], 36) * 1000;
  if (!isFinite(expiraEmMs) || Date.now() > expiraEmMs) return "";
  return num;
}

/** Rota territorios/compartilhar (com login). */
function gerarLinkCartaoCompartilhado(usuario, payload) {
  const num = normalizarNumeroTerritorio(payload && payload.numeroTerritorio);
  if (!num) return respostaJson({ sucesso: false, codigo: 400, erro: "Número de território inválido." });

  const territorio = listarTodosTerritoriosConsolidados(usuario).find(t => String(t.numero) === num);
  if (!territorio || territorio.statusReal === "INATIVO") {
    return respostaJson({ sucesso: false, codigo: 404, erro: "Território não encontrado ou inativo." });
  }
  if (!temPermissao(usuario, "territorios.compartilhar") && !territorio.emMinhaPosse) {
    return respostaJson({
      sucesso: false,
      codigo: 403,
      erro: "Apenas o dirigente que está com o cartão (ou um Supervisor/Administrador) pode compartilhar o link."
    });
  }

  const dias = Math.min(Math.max(Number(lerPropriedade("LINK_CARTAO_DIAS", LINK_CARTAO_DIAS_PADRAO)) || LINK_CARTAO_DIAS_PADRAO, 1), 365);
  const expiraEmSeg = Math.floor(Date.now() / 1000) + dias * 86400;
  const exp36 = expiraEmSeg.toString(36);
  const token = num + "." + exp36 + "." + assinarLinkCartao(num, exp36);
  registrarAuditoria("LINK_CARTAO_GERADO", usuario.nome, usuario.email, num, "SUCESSO", `Link do cartão válido por ${dias} dia(s)`);
  return respostaJson({ sucesso: true, token: token, expiraEm: expiraEmSeg * 1000, dias: dias });
}

/** Rota publico/cartao (SEM login): só o necessário para desenhar o cartão. */
function responderCartaoPublico(payload) {
  if (!consumirCota("CARTAO_PUBLICO", LINK_CARTAO_PUBLICO_LIMITE_MIN, 60)) {
    return respostaJson({ sucesso: false, codigo: 429, erro: "Muitos acessos agora. Tente de novo em um minuto." });
  }
  const num = validarTokenLinkCartao(payload && payload.token);
  if (!num) {
    registrarAuditoriaLimitada("LINK_CARTAO_INVALIDO", 600, "LINK_CARTAO_INVALIDO", "-", "-", "-", "NEGADO", "Link de cartão inválido ou vencido");
    return respostaJson({ sucesso: false, codigo: 403, erro: "Este link é inválido ou já venceu. Peça um link novo ao dirigente." });
  }

  const base = obterBaseTerritorios(false);
  const t = base.territorios.find(item => String(item._chave) === num);
  if (!t || t.statusReal === "INATIVO" || !t.wkt) {
    return respostaJson({ sucesso: false, codigo: 404, erro: "Este cartão não está mais disponível." });
  }

  // Vizinhos: só número e polígono, dos que tocam a área ao redor do cartão
  const limites = extrairLimitesWkt(t.wkt);
  const vizinhos = [];
  if (limites) {
    const padLat = (limites.maxLat - limites.minLat) * 0.6;
    const padLng = (limites.maxLng - limites.minLng) * 0.6;
    for (const outro of base.territorios) {
      if (outro._chave === t._chave || outro.statusReal === "INATIVO" || !outro.wkt) continue;
      const l = extrairLimitesWkt(outro.wkt);
      if (!l) continue;
      const cruza = l.minLat <= limites.maxLat + padLat && l.maxLat >= limites.minLat - padLat &&
        l.minLng <= limites.maxLng + padLng && l.maxLng >= limites.minLng - padLng;
      if (cruza) vizinhos.push({ numero: outro.numero, wkt: outro.wkt });
    }
  }

  const progresso = obterProgressoCampo(false, base);
  const predios = ((progresso && progresso.predios) || {})[num] || [];
  return respostaJson({
    sucesso: true,
    cartao: {
      numero: t.numero,
      bairro: t.bairro,
      tipo: t.tipo,
      wkt: t.wkt,
      predios: predios.map(p => ({
        nomeEdificio: p.nomeEdificio,
        endereco: p.endereco,
        latitude: p.latitude,
        longitude: p.longitude
      }))
    },
    vizinhos: vizinhos
  });
}

function erroMetodoNaoPermitido() {
  return respostaJson({ sucesso: false, codigo: 405, erro: "Método HTTP não permitido para esta rota. Utilize POST." });
}

function respostaJson(objeto) {
  return ContentService
    .createTextOutput(JSON.stringify(objeto))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * ============================================================================
 * CAMADA DE ACESSO SEGURO À PLANILHA (CLI / AUTOMAÇÃO / DIAGNÓSTICO)
 * ============================================================================
 * Execute a função 'gerarChaveDiagnosticoSegura()' uma única vez no editor do
 * Google Apps Script para criar a chave em PropertiesService (fora do código-fonte).
 */
function gerarChaveDiagnosticoSegura() {
  const novaChave = "DIAG_" + Utilities.getUuid().replace(/-/g, "") + Utilities.getUuid().replace(/-/g, "");
  PropertiesService.getScriptProperties().setProperty("CLI_DIAGNOSTIC_KEY", novaChave);
  Logger.log("Chave gerada e salva em ScriptProperties (copie para o seu arquivo .env local): " + novaChave);
  return novaChave;
}

function processarInspecaoSeguraPlanilha(payload) {
  // Rota DESLIGADA por padrão. Para usar temporariamente, defina a ScriptProperty
  // DIAGNOSTICO_HABILITADO = true no editor do Apps Script e remova ao terminar.
  if (lerPropriedade("DIAGNOSTICO_HABILITADO", "false") !== "true") {
    return respostaJson({ sucesso: false, codigo: 404, erro: "Rota 'dev/inspecionar-planilha' não encontrada na API." });
  }

  // Bloqueio por excesso de tentativas inválidas (força bruta / DoS)
  const cache = CacheService.getScriptCache();
  const janela = Math.floor(Date.now() / 600000);
  const chaveFalhas = "RL_DIAG_FAIL_" + janela;
  const falhas = Number(cache.get(chaveFalhas) || 0);
  if (falhas >= CONFIG.DIAG_FALHAS_MAX_10MIN) {
    return respostaJson({ sucesso: false, codigo: 429, erro: "Muitas tentativas inválidas. Tente novamente em alguns minutos." });
  }

  const chaveConfigurada = lerPropriedade("CLI_DIAGNOSTIC_KEY", "");
  const chaveRecebida = String(payload.diagnosticKey || "").trim();

  if (!chaveConfigurada || !chaveRecebida || !compararSeguro(chaveRecebida, chaveConfigurada)) {
    cache.put(chaveFalhas, String(falhas + 1), 660);
    registrarAuditoriaLimitada("DIAG_NEGADO", 600, "INSPECAO_CLI_NEGADA", "CLI/Agente", "-", "-", "NEGADO", "Chave de diagnóstico ausente ou inválida (registro agregado a cada 10 min)");
    return respostaJson({
      sucesso: false,
      codigo: 403,
      erro: "Chave de diagnóstico inválida."
    });
  }

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const operacao = String(payload.operacao || "resumo").trim();

  if (operacao === "resumo") {
    const abas = ss.getSheets().map(s => {
      const ultimaLinha = s.getLastRow();
      const ultimaColuna = s.getLastColumn();
      const cabecalhos = ultimaLinha > 0 && ultimaColuna > 0
        ? s.getRange(1, 1, 1, ultimaColuna).getValues()[0].map(c => String(c))
        : [];
      return {
        nome: s.getName(),
        totalLinhas: ultimaLinha,
        totalColunas: ultimaColuna,
        cabecalhos: cabecalhos
      };
    });

    registrarAuditoria("INSPECAO_CLI_RESUMO", "CLI/Agente", "automacao@local", "-", "SUCESSO", "Leitura de metadados das abas");
    return respostaJson({
      sucesso: true,
      planilhaNome: ss.getName(),
      abas: abas
    });
  }

  if (operacao === "ler-aba") {
    const nomeAba = String(payload.aba || "Respostas").trim();
    if (CONFIG.ABAS_BLOQUEADAS_DIAGNOSTICO.some(a => a.toLowerCase() === nomeAba.toLowerCase())) {
      registrarAuditoria("INSPECAO_CLI_ABA_BLOQUEADA", "CLI/Agente", "automacao@local", "-", "NEGADO", `Aba sensível: ${nomeAba}`);
      return respostaJson({ sucesso: false, codigo: 403, erro: `A aba '${nomeAba}' contém dados sensíveis e não pode ser lida pela rota de diagnóstico.` });
    }
    const limite = Math.min(Math.max(Number(payload.limite) || 50, 1), 500);
    const sheet = ss.getSheetByName(nomeAba);

    if (!sheet) {
      return respostaJson({ sucesso: false, codigo: 404, erro: `Aba '${nomeAba}' não encontrada na planilha.` });
    }

    const dados = sheet.getDataRange().getDisplayValues();
    const cabecalhos = dados.length > 0 ? dados[0] : [];
    const linhas = dados.slice(1);
    const recorte = payload.ultimas ? linhas.slice(-limite) : linhas.slice(0, limite);

    registrarAuditoria("INSPECAO_CLI_ABA", "CLI/Agente", "automacao@local", "-", "SUCESSO", `Aba: ${nomeAba} (${recorte.length} linhas)`);
    return respostaJson({
      sucesso: true,
      aba: nomeAba,
      totalLinhasDados: linhas.length,
      cabecalhos: cabecalhos,
      linhas: recorte
    });
  }

  if (operacao === "inicializar-predios") {
    const sheetPredios = inicializarOuObterAbaPredios(ss);
    const total = Math.max(0, sheetPredios.getLastRow() - 1);
    registrarAuditoria("INICIALIZAR_ABA_PREDIOS", "CLI/Agente", "automacao@local", "-", "SUCESSO", `Total prédios: ${total}`);
    return respostaJson({
      sucesso: true,
      aba: "Predios",
      totalPredios: total
    });
  }

  return respostaJson({ sucesso: false, codigo: 400, erro: `Operação '${operacao}' não reconhecida.` });
}

/**
 * ============================================================================
 * CAMADA 11: GESTÃO DE PRÉDIOS POR TERRITÓRIO (CONFORMIDADE LGPD PRIVACY BY DESIGN)
 * ============================================================================
 * - Armazena exclusivamente metadados logísticos do edifício e data macro de conclusão.
 * - Descarta automaticamente qualquer registro fora dos 94 territórios ativos da Congregação Norte.
 */
function inicializarOuObterAbaPredios(ss) {
  let sheet = ss.getSheetByName("Predios");
  if (!sheet) {
    sheet = ss.insertSheet("Predios");
    sheet.appendRow([
      "IdPredio",
      "NumeroTerritorio",
      "NomeEdificio",
      "Endereco",
      "Andares",
      "Apartamentos",
      "TipoInterfone",
      "TagsLogisticas",
      "ReferenciaComercial",
      "Latitude",
      "Longitude",
      "UltimaDataConclusao",
      "AptosTrabalhados"
    ]);
    if (PREDIOS_SEMENTE_NORTE.length > 0) {
      const linhasIniciais = PREDIOS_SEMENTE_NORTE.map(r => [
        r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8], r[9], r[10], ""
      ]);
      sheet.getRange(2, 1, linhasIniciais.length, 12).setValues(linhasIniciais);
    }
    SpreadsheetApp.flush();
  }
  return sheet;
}

function carregarPrediosPorTerritorio(ss, territoriosAtivosSet) {
  const sheet = inicializarOuObterAbaPredios(ss);
  const dados = sheet.getDataRange().getValues();
  const fuso = Session.getScriptTimeZone();
  const porTerritorio = {};

  for (let i = 1; i < dados.length; i++) {
    const idPredio = String(dados[i][0] || "").trim();
    const numTerr = String(dados[i][1] || "").trim().replace(/^0+/, "");
    if (!idPredio || !numTerr) continue;

    // Descarta estritamente qualquer prédio cujo território não pertença aos 94 cartões ativos da Congregação Norte
    if (territoriosAtivosSet && !territoriosAtivosSet.has(numTerr)) continue;

    const tagsRaw = String(dados[i][7] || "").trim();
    const dtConclRaw = dados[i][11];
    let ultimaDataConclusao = "";
    if (dtConclRaw) {
      const ts = extrairTimestamp(dtConclRaw);
      ultimaDataConclusao = ts ? Utilities.formatDate(new Date(ts), fuso, "yyyy-MM-dd") : String(dtConclRaw).trim();
    }

    if (!porTerritorio[numTerr]) porTerritorio[numTerr] = [];
    porTerritorio[numTerr].push({
      idPredio: idPredio,
      numeroTerritorio: Number(numTerr),
      nomeEdificio: String(dados[i][2] || "Edifício s/ nome").trim(),
      endereco: String(dados[i][3] || "").trim(),
      andares: Number(dados[i][4] || 0),
      apartamentos: Number(dados[i][5] || 0),
      tipoInterfone: String(dados[i][6] || "NAO_INFORMADO").trim(),
      tagsLogisticas: tagsRaw ? tagsRaw.split(",").map(s => s.trim()).filter(Boolean) : [],
      referenciaComercial: String(dados[i][8] || "").trim(),
      latitude: Number(dados[i][9] || 0),
      longitude: Number(dados[i][10] || 0),
      ultimaDataConclusao: ultimaDataConclusao,
      trabalhadoNesteCiclo: Boolean(ultimaDataConclusao),
      aptosTrabalhados: normalizarApartamentos(lerListaJson(dados[i][COL_PREDIO_APTOS - 1])),
      aptosPorAndar: Number(dados[i][COL_PREDIO_POR_ANDAR - 1] || 0)
    });
  }

  // Sugestões de cadastro aguardando revisão (só números e data; sem dados do autor)
  let pendentes = {};
  try {
    pendentes = carregarRevisoesPendentesPorPredio(ss);
  } catch (e) {
    Logger.log("Aviso ao ler revisões de prédios: " + e.message);
  }
  Object.keys(porTerritorio).forEach(num => porTerritorio[num].forEach(p => {
    p.revisaoPendente = pendentes[p.idPredio] || null;
  }));

  return porTerritorio;
}

function alternarPredioTrabalhadoTransacional(usuario, payload) {
  const idPredio = String((payload && payload.idPredio) || "").trim();
  const numTerr = String((payload && payload.numeroTerritorio) || "").trim().replace(/^0+/, "");
  const trabalhado = Boolean(payload && payload.trabalhado);

  if (!idPredio || !numTerr) {
    return respostaJson({ sucesso: false, codigo: 400, erro: "Identificador do prédio e território são obrigatórios." });
  }

  const todos = listarTodosTerritoriosConsolidados(usuario);
  const territorio = todos.find(t => String(t.numero) === numTerr);
  if (!territorio) {
    return respostaJson({ sucesso: false, codigo: 404, erro: "Território não encontrado." });
  }

  if (!temPermissao(usuario, "progresso.alheio") && (!territorio.emMinhaPosse || territorio.statusReal !== "OCUPADO")) {
    return respostaJson({
      sucesso: false,
      codigo: 403,
      erro: "Apenas o dirigente que está com o território em mãos (ou um Administrador) pode marcar prédios trabalhados."
    });
  }

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = inicializarOuObterAbaPredios(ss);
  const dados = sheet.getDataRange().getValues();
  const dataIso = trabalhado ? Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd") : "";

  for (let i = 1; i < dados.length; i++) {
    if (String(dados[i][0] || "").trim() === idPredio) {
      // O prédio precisa pertencer ao território cuja posse foi validada acima
      const numTerrPredio = String(dados[i][1] || "").trim().replace(/^0+/, "");
      if (numTerrPredio !== numTerr) {
        registrarAuditoria("PREDIO_TERRITORIO_DIVERGENTE", usuario.nome, usuario.email, numTerr, "NEGADO", `${idPredio} pertence ao T-${numTerrPredio}`);
        return respostaJson({ sucesso: false, codigo: 403, erro: "Este prédio não pertence ao território informado." });
      }
      sheet.getRange(i + 1, 12).setValue(dataIso);
      SpreadsheetApp.flush();
      registrarAuditoria(
        trabalhado ? "PREDIO_TRABALHADO" : "PREDIO_DESMARCADO",
        usuario.nome,
        usuario.email,
        numTerr,
        "SUCESSO",
        idPredio + " (" + String(dados[i][2] || "") + ")"
      );
      return respostaJson({
        sucesso: true,
        idPredio: idPredio,
        numeroTerritorio: Number(numTerr),
        trabalhado: trabalhado,
        ultimaDataConclusao: dataIso,
        mensagem: trabalhado ? "Prédio marcado como trabalhado neste ciclo!" : "Marcação do prédio removida."
      });
    }
  }

  return respostaJson({ sucesso: false, codigo: 404, erro: "Prédio não encontrado na base da Congregação Norte." });
}

/**
 * Encerra o ciclo de prédios de um território na devolução.
 * Regra: o histórico (prédios concluídos + apartamentos trabalhados) é PRESERVADO entre
 * devoluções até que TODOS os prédios do cartão estejam concluídos. Só então o cartão é
 * considerado completo em relação aos prédios e o histórico é zerado para o próximo ciclo.
 */
function encerrarCicloPrediosNaDevolucao(ss, numeroTerritorio) {
  const resumo = { totalPredios: 0, prediosConcluidos: 0, cicloPrediosCompleto: false };
  try {
    const numAlvo = String(numeroTerritorio || "").trim().replace(/^0+/, "");
    const sheet = ss.getSheetByName("Predios");
    if (!sheet) return resumo;
    const dados = sheet.getDataRange().getValues();
    const linhas = [];
    for (let i = 1; i < dados.length; i++) {
      if (!String(dados[i][0] || "").trim()) continue;
      const nLinha = String(dados[i][1] || "").trim().replace(/^0+/, "");
      if (nLinha !== numAlvo) continue;
      linhas.push(i + 1);
      resumo.totalPredios++;
      if (dados[i][COL_PREDIO_CONCLUSAO - 1]) resumo.prediosConcluidos++;
    }

    resumo.cicloPrediosCompleto = resumo.totalPredios > 0 && resumo.prediosConcluidos === resumo.totalPredios;
    if (resumo.cicloPrediosCompleto) {
      const temColunaAptos = sheet.getLastColumn() >= COL_PREDIO_APTOS;
      for (const linha of linhas) {
        sheet.getRange(linha, COL_PREDIO_CONCLUSAO).setValue("");
        if (temColunaAptos) sheet.getRange(linha, COL_PREDIO_APTOS).setValue("");
      }
    }
  } catch (e) {
    Logger.log("Aviso ao encerrar ciclo de prédios do território: " + e.message);
  }
  return resumo;
}

/**
 * Efeitos da devolução sobre o progresso registrado pelo dirigente:
 * - Alfinetes de quadras trabalhadas: sempre apagados.
 * - Prédios/apartamentos: mantidos até todos os prédios do cartão serem concluídos.
 */
function encerrarProgressoNaDevolucao(ss, numeroTerritorio) {
  limparQuadrasDoTerritorio(ss, numeroTerritorio);
  encerrarCicloPontosNaDevolucao(ss, numeroTerritorio);
  return encerrarCicloPrediosNaDevolucao(ss, numeroTerritorio);
}

/**
 * ============================================================================
 * CAMADA 12: PROGRESSO DO CARTÃO EM CAMPO (QUADRAS E APARTAMENTOS TRABALHADOS)
 * ============================================================================
 * - Quadras: alfinetes (lat/lng) dentro dos limites do território, válidos só enquanto
 *   o cartão está em posse. Uma linha por território na aba 'QuadrasTrabalhadas'.
 * - Apartamentos: apenas o identificador da unidade (ex.: "101") já visitada, sem
 *   qualquer dado de morador (LGPD). Coluna 'AptosTrabalhados' da aba 'Predios'.
 */
const COL_PREDIO_CONCLUSAO = 12;
const COL_PREDIO_APTOS = 13;
const LIMITE_PINOS_QUADRAS = 80;
const LIMITE_APTOS_POR_PREDIO = 300;
const ABA_QUADRAS = "QuadrasTrabalhadas";

function lerListaJson(valor) {
  if (valor === null || valor === undefined || valor === "") return [];
  try {
    const lista = JSON.parse(String(valor));
    return Array.isArray(lista) ? lista : [];
  } catch (e) {
    return [];
  }
}

/**
 * Normaliza identificadores de apartamentos: texto curto alfanumérico (ex.: "101", "12B", "BL2-304"),
 * em maiúsculas, sem duplicatas, em ordem natural. Itens inválidos são descartados.
 */
function normalizarApartamentos(listaRaw) {
  if (!Array.isArray(listaRaw)) return [];
  const vistos = {};
  const saida = [];
  for (const item of listaRaw) {
    if (typeof item !== "string" && typeof item !== "number") continue;
    const rotulo = String(item).toUpperCase().trim().replace(/\s+/g, " ");
    if (!/^[A-Z0-9][A-Z0-9 \-]{0,9}$/.test(rotulo)) continue;
    if (vistos[rotulo]) continue;
    vistos[rotulo] = true;
    saida.push(rotulo);
    if (saida.length >= LIMITE_APTOS_POR_PREDIO) break;
  }
  return saida.sort((a, b) => a.localeCompare(b, "pt-BR", { numeric: true }));
}

/**
 * Caixa delimitadora (com pequena margem) do polígono WKT do território ("lng lat" por vértice).
 */
function extrairLimitesWkt(wkt) {
  const regex = /(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/g;
  const texto = String(wkt || "");
  let m;
  let minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity;
  while ((m = regex.exec(texto)) !== null) {
    const lng = Number(m[1]);
    const lat = Number(m[2]);
    if (!isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) continue;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lng < minLng) minLng = lng;
    if (lng > maxLng) maxLng = lng;
  }
  if (!isFinite(minLat) || !isFinite(minLng)) return null;
  const margemLat = Math.max((maxLat - minLat) * 0.1, 0.0003);
  const margemLng = Math.max((maxLng - minLng) * 0.1, 0.0003);
  return {
    minLat: minLat - margemLat,
    maxLat: maxLat + margemLat,
    minLng: minLng - margemLng,
    maxLng: maxLng + margemLng
  };
}

/**
 * Valida e normaliza os alfinetes de quadras. Retorna null se a lista for inválida
 * (formato incorreto, acima do limite ou algum ponto fora da área do território).
 */
function normalizarPinosQuadras(pinosRaw, limites) {
  if (!Array.isArray(pinosRaw) || pinosRaw.length > LIMITE_PINOS_QUADRAS) return null;
  const vistos = {};
  const saida = [];
  for (const p of pinosRaw) {
    if (!p || typeof p !== "object") return null;
    const lat = Number(p.lat);
    const lng = Number(p.lng);
    if (!isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
    if (limites && (lat < limites.minLat || lat > limites.maxLat || lng < limites.minLng || lng > limites.maxLng)) return null;
    const latR = Math.round(lat * 1e6) / 1e6;
    const lngR = Math.round(lng * 1e6) / 1e6;
    const chave = latR + "_" + lngR;
    if (vistos[chave]) continue;
    vistos[chave] = true;
    saida.push({ lat: latR, lng: lngR });
  }
  return saida;
}

function obterAbaQuadras(ss, criarSeAusente) {
  let sheet = ss.getSheetByName(ABA_QUADRAS);
  if (!sheet && criarSeAusente) {
    sheet = ss.insertSheet(ABA_QUADRAS);
    sheet.appendRow(["NumeroTerritorio", "PinosJson", "AtualizadoEm"]);
  }
  return sheet;
}

function carregarQuadrasPorTerritorio(ss) {
  const porTerritorio = {};
  const sheet = obterAbaQuadras(ss, false);
  if (!sheet) return porTerritorio;
  const dados = sheet.getDataRange().getValues();
  for (let i = 1; i < dados.length; i++) {
    const num = String(dados[i][0] || "").trim().replace(/^0+/, "");
    if (!num) continue;
    const pinos = [];
    for (const par of lerListaJson(dados[i][1])) {
      if (!Array.isArray(par)) continue;
      const lat = Number(par[0]);
      const lng = Number(par[1]);
      if (isFinite(lat) && isFinite(lng)) pinos.push({ lat: lat, lng: lng });
    }
    if (pinos.length) porTerritorio[num] = pinos;
  }
  return porTerritorio;
}

function gravarQuadrasDoTerritorio(ss, numeroTerritorio, pinos) {
  const numAlvo = String(numeroTerritorio || "").trim().replace(/^0+/, "");
  const sheet = obterAbaQuadras(ss, pinos.length > 0);
  if (!sheet) return;
  const json = JSON.stringify(pinos.map(p => [p.lat, p.lng]));
  const dados = sheet.getDataRange().getValues();
  for (let i = 1; i < dados.length; i++) {
    if (String(dados[i][0] || "").trim().replace(/^0+/, "") === numAlvo) {
      sheet.getRange(i + 1, 2, 1, 2).setValues([[json, new Date()]]);
      return;
    }
  }
  if (pinos.length > 0) sheet.appendRow([Number(numAlvo), json, new Date()]);
}

function limparQuadrasDoTerritorio(ss, numeroTerritorio) {
  try {
    gravarQuadrasDoTerritorio(ss, numeroTerritorio, []);
  } catch (e) {
    Logger.log("Aviso ao limpar quadras do território: " + e.message);
  }
}

/**
 * Localiza o território e confirma que o usuário pode registrar progresso nele
 * (dirigente com o cartão em mãos ou Administrador). Retorna { territorio } ou { erro }.
 */
function validarPosseParaProgresso(usuario, numTerr) {
  const todos = listarTodosTerritoriosConsolidados(usuario);
  const territorio = todos.find(t => String(t.numero) === numTerr);
  if (!territorio) {
    return { erro: respostaJson({ sucesso: false, codigo: 404, erro: "Território não encontrado." }) };
  }
  if (territorio.statusReal !== "OCUPADO" || (!temPermissao(usuario, "progresso.alheio") && !territorio.emMinhaPosse)) {
    return {
      erro: respostaJson({
        sucesso: false,
        codigo: 403,
        erro: "Apenas o dirigente que está com o território em mãos (ou um Administrador) pode registrar o que já foi trabalhado."
      })
    };
  }
  return { territorio: territorio };
}

function salvarQuadrasTrabalhadasTransacional(usuario, payload) {
  const numTerr = String((payload && payload.numeroTerritorio) || "").trim().replace(/^0+/, "");
  if (!numTerr || isNaN(Number(numTerr))) {
    return respostaJson({ sucesso: false, codigo: 400, erro: "Número de território inválido." });
  }

  const validacao = validarPosseParaProgresso(usuario, numTerr);
  if (validacao.erro) return validacao.erro;

  const limites = extrairLimitesWkt(validacao.territorio.wkt);
  if (!limites) {
    return respostaJson({ sucesso: false, codigo: 409, erro: "Este território não possui mapa cadastrado para marcar quadras." });
  }

  const pinos = normalizarPinosQuadras(payload && payload.pinos, limites);
  if (!pinos) {
    return respostaJson({
      sucesso: false,
      codigo: 400,
      erro: `Alfinetes inválidos: marque no máximo ${LIMITE_PINOS_QUADRAS} pontos, todos dentro da área do território.`
    });
  }

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  gravarQuadrasDoTerritorio(ss, numTerr, pinos);
  SpreadsheetApp.flush();
  registrarAuditoria("QUADRAS_TRABALHADAS", usuario.nome, usuario.email, numTerr, "SUCESSO", `${pinos.length} alfinete(s)`);

  return respostaJson({
    sucesso: true,
    numeroTerritorio: Number(numTerr),
    quadrasTrabalhadas: pinos,
    mensagem: pinos.length
      ? `${pinos.length} quadra(s) marcada(s) como trabalhada(s) no Território ${numTerr}.`
      : `Marcações de quadras do Território ${numTerr} removidas.`
  });
}

function marcarApartamentosTransacional(usuario, payload) {
  const idPredio = String((payload && payload.idPredio) || "").trim();
  const numTerr = String((payload && payload.numeroTerritorio) || "").trim().replace(/^0+/, "");
  if (!idPredio || !numTerr) {
    return respostaJson({ sucesso: false, codigo: 400, erro: "Identificador do prédio e território são obrigatórios." });
  }
  if (!payload || !Array.isArray(payload.apartamentos) || payload.apartamentos.length > LIMITE_APTOS_POR_PREDIO) {
    return respostaJson({ sucesso: false, codigo: 400, erro: "Lista de apartamentos inválida." });
  }

  const aptos = normalizarApartamentos(payload.apartamentos);
  if (aptos.length !== payload.apartamentos.length) {
    return respostaJson({
      sucesso: false,
      codigo: 400,
      erro: "Informe apenas o número/identificação de cada apartamento (até 10 letras ou números, ex.: 101, 12B), sem repetir."
    });
  }

  const validacao = validarPosseParaProgresso(usuario, numTerr);
  if (validacao.erro) return validacao.erro;

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = inicializarOuObterAbaPredios(ss);
  const dados = sheet.getDataRange().getValues();

  for (let i = 1; i < dados.length; i++) {
    if (String(dados[i][0] || "").trim() !== idPredio) continue;

    const numTerrPredio = String(dados[i][1] || "").trim().replace(/^0+/, "");
    if (numTerrPredio !== numTerr) {
      registrarAuditoria("PREDIO_TERRITORIO_DIVERGENTE", usuario.nome, usuario.email, numTerr, "NEGADO", `${idPredio} pertence ao T-${numTerrPredio}`);
      return respostaJson({ sucesso: false, codigo: 403, erro: "Este prédio não pertence ao território informado." });
    }

    if (!String(sheet.getRange(1, COL_PREDIO_APTOS).getValue() || "").trim()) {
      sheet.getRange(1, COL_PREDIO_APTOS).setValue("AptosTrabalhados");
    }
    sheet.getRange(i + 1, COL_PREDIO_APTOS).setValue(aptos.length ? JSON.stringify(aptos) : "");
    SpreadsheetApp.flush();
    registrarAuditoria("APTOS_TRABALHADOS", usuario.nome, usuario.email, numTerr, "SUCESSO", `${idPredio}: ${aptos.length} apto(s)`);

    return respostaJson({
      sucesso: true,
      idPredio: idPredio,
      numeroTerritorio: Number(numTerr),
      aptosTrabalhados: aptos,
      mensagem: `${aptos.length} apartamento(s) registrado(s) como trabalhado(s) neste prédio.`
    });
  }

  return respostaJson({ sucesso: false, codigo: 404, erro: "Prédio não encontrado na base da Congregação Norte." });
}

/**
 * ============================================================================
 * REVISÃO DO CADASTRO DE PRÉDIOS (sugestão → revisão, como um pull request)
 * ============================================================================
 * Quem está com o cartão sugere andares e apartamentos por andar de um prédio. A sugestão fica
 * PENDENTE na aba 'PrediosRevisoes' até um ADMIN aprovar (grava na aba 'Predios') ou recusar.
 * - Uma sugestão pendente por prédio: a mais nova substitui a anterior (status SUBSTITUIDA).
 * - Sugestão feita por ADMIN é aplicada na hora e fica registrada como APROVADA.
 * - A listagem mostra a todos só os números propostos e a data (sem nome nem e-mail do autor).
 */
const COL_PREDIO_POR_ANDAR = 14;
const LIMITE_ANDARES_PREDIO = 60;
const LIMITE_APTOS_POR_ANDAR = 12;
const LIMITE_OBS_REVISAO = 200;
const CABECALHO_REVISOES_PREDIOS = [
  "IdRevisao", "CriadaEm", "IdPredio", "NumeroTerritorio", "NomeEdificio", "AutorNome", "AutorEmail",
  "AndaresAntes", "AptosPorAndarAntes", "ApartamentosAntes", "AndaresProposto", "AptosPorAndarProposto",
  "Observacao", "Status", "RevisorNome", "RevisorEmail", "RevisadaEm", "MotivoRevisao"
];
// Índices (base 0) das colunas da aba PrediosRevisoes
const REV = {
  ID: 0, CRIADA: 1, PREDIO: 2, TERR: 3, NOME: 4, AUTOR: 5, AUTOR_EMAIL: 6,
  ANDARES_ANTES: 7, POR_ANDAR_ANTES: 8, APTOS_ANTES: 9, ANDARES: 10, POR_ANDAR: 11,
  OBS: 12, STATUS: 13, REVISOR: 14, REVISOR_EMAIL: 15, REVISADA: 16, MOTIVO: 17
};

function obterAbaRevisoesPredios(ss, criarSeAusente) {
  let sheet = ss.getSheetByName("PrediosRevisoes");
  if (!sheet && criarSeAusente) {
    sheet = ss.insertSheet("PrediosRevisoes");
    sheet.appendRow(CABECALHO_REVISOES_PREDIOS);
  }
  return sheet;
}

function inteiroNoIntervalo(valor, min, max) {
  const n = Number(valor);
  if (!Number.isFinite(n) || Math.floor(n) !== n || n < min || n > max) return null;
  return n;
}

function formatarDataHoraRevisao(valor) {
  const ts = extrairTimestamp(valor);
  if (!ts) return "";
  try {
    return Utilities.formatDate(new Date(ts), Session.getScriptTimeZone(), "yyyy-MM-dd HH:mm");
  } catch (e) {
    return new Date(ts).toISOString().slice(0, 16).replace("T", " ");
  }
}

/** Sugestões PENDENTES por prédio (a mais recente), sem dados do autor: { idPredio: {...} }. */
function carregarRevisoesPendentesPorPredio(ss) {
  const sheet = obterAbaRevisoesPredios(ss, false);
  const pendentes = {};
  if (!sheet) return pendentes;
  const dados = sheet.getDataRange().getValues();
  for (let i = 1; i < dados.length; i++) {
    if (String(dados[i][REV.STATUS] || "") !== "PENDENTE") continue;
    const idPredio = String(dados[i][REV.PREDIO] || "").trim();
    if (!idPredio) continue;
    pendentes[idPredio] = {
      andares: Number(dados[i][REV.ANDARES] || 0),
      aptosPorAndar: Number(dados[i][REV.POR_ANDAR] || 0),
      criadaEm: formatarDataHoraRevisao(dados[i][REV.CRIADA])
    };
  }
  return pendentes;
}

/** Grava andares, aptos por andar e o total (andares × aptos por andar) na linha do prédio. */
function aplicarCadastroPredio(sheet, linha, andares, aptosPorAndar) {
  if (!String(sheet.getRange(1, COL_PREDIO_POR_ANDAR).getValue() || "").trim()) {
    sheet.getRange(1, COL_PREDIO_POR_ANDAR).setValue("AptosPorAndar");
  }
  sheet.getRange(linha, 5, 1, 2).setValues([[andares, andares * aptosPorAndar]]);
  sheet.getRange(linha, COL_PREDIO_POR_ANDAR).setValue(aptosPorAndar);
}

function sugerirCadastroPredioTransacional(usuario, payload) {
  const idPredio = String((payload && payload.idPredio) || "").trim();
  const numTerr = String((payload && payload.numeroTerritorio) || "").trim().replace(/^0+/, "");
  if (!idPredio || !numTerr) {
    return respostaJson({ sucesso: false, codigo: 400, erro: "Identificador do prédio e território são obrigatórios." });
  }
  const andares = inteiroNoIntervalo(payload.andares, 1, LIMITE_ANDARES_PREDIO);
  const aptosPorAndar = inteiroNoIntervalo(payload.aptosPorAndar, 1, LIMITE_APTOS_POR_ANDAR);
  if (andares === null || aptosPorAndar === null) {
    return respostaJson({
      sucesso: false,
      codigo: 400,
      erro: `Informe andares (1 a ${LIMITE_ANDARES_PREDIO}) e apartamentos por andar (1 a ${LIMITE_APTOS_POR_ANDAR}).`
    });
  }
  const observacao = String((payload && payload.observacao) || "").replace(/\s+/g, " ").trim().slice(0, LIMITE_OBS_REVISAO);

  const validacao = validarPosseParaProgresso(usuario, numTerr);
  if (validacao.erro) return validacao.erro;

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = inicializarOuObterAbaPredios(ss);
  const dados = sheet.getDataRange().getValues();
  let linha = -1;
  for (let i = 1; i < dados.length; i++) {
    if (String(dados[i][0] || "").trim() === idPredio) { linha = i; break; }
  }
  if (linha < 0) {
    return respostaJson({ sucesso: false, codigo: 404, erro: "Prédio não encontrado na base da Congregação Norte." });
  }
  if (String(dados[linha][1] || "").trim().replace(/^0+/, "") !== numTerr) {
    return respostaJson({ sucesso: false, codigo: 403, erro: "Este prédio não pertence ao território informado." });
  }

  const antes = {
    andares: Number(dados[linha][4] || 0),
    apartamentos: Number(dados[linha][5] || 0),
    aptosPorAndar: Number(dados[linha][COL_PREDIO_POR_ANDAR - 1] || 0)
  };
  if (antes.andares === andares && antes.aptosPorAndar === aptosPorAndar && antes.apartamentos === andares * aptosPorAndar) {
    return respostaJson({ sucesso: false, codigo: 409, erro: "O cadastro deste prédio já tem esses números." });
  }

  const ehAdmin = temPermissao(usuario, "predios.revisar");
  const abaRev = obterAbaRevisoesPredios(ss, true);
  const revs = abaRev.getDataRange().getValues();
  // Uma sugestão pendente por prédio: a nova substitui as anteriores
  for (let i = 1; i < revs.length; i++) {
    if (String(revs[i][REV.PREDIO] || "").trim() === idPredio && revs[i][REV.STATUS] === "PENDENTE") {
      abaRev.getRange(i + 1, REV.STATUS + 1).setValue("SUBSTITUIDA");
    }
  }

  const agora = new Date();
  const idRevisao = "REV-" + Utilities.getUuid().slice(0, 8).toUpperCase();
  abaRev.appendRow(sanitizarLinha([
    idRevisao, agora, idPredio, Number(numTerr), String(dados[linha][2] || ""), usuario.nome, usuario.email,
    antes.andares, antes.aptosPorAndar, antes.apartamentos, andares, aptosPorAndar, observacao,
    ehAdmin ? "APROVADA" : "PENDENTE",
    ehAdmin ? usuario.nome : "", ehAdmin ? usuario.email : "", ehAdmin ? agora : "", ehAdmin ? "Aplicada pelo administrador" : ""
  ], 254));

  if (ehAdmin) aplicarCadastroPredio(sheet, linha + 1, andares, aptosPorAndar);
  SpreadsheetApp.flush();
  registrarAuditoria(ehAdmin ? "PREDIO_CADASTRO_ATUALIZADO" : "PREDIO_CADASTRO_SUGERIDO", usuario.nome, usuario.email, numTerr, "SUCESSO",
    `${idPredio}: ${antes.andares}×${antes.aptosPorAndar || "?"} → ${andares}×${aptosPorAndar} (${idRevisao})`);

  return respostaJson({
    sucesso: true,
    idRevisao: idRevisao,
    aplicada: ehAdmin,
    idPredio: idPredio,
    numeroTerritorio: Number(numTerr),
    andares: andares,
    aptosPorAndar: aptosPorAndar,
    mensagem: ehAdmin
      ? "Cadastro do prédio atualizado."
      : "Sugestão enviada. Um administrador vai revisar antes de mudar o cadastro."
  });
}

/** Para o painel: pendentes (mais antigas primeiro) + últimas decididas, com o cadastro atual. */
function listarRevisoesPrediosAdmin(limiteDecididas) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = obterAbaRevisoesPredios(ss, false);
  if (!sheet) return { pendentes: [], decididas: [] };
  const dados = sheet.getDataRange().getValues();

  const atuais = {};
  const dadosPredios = inicializarOuObterAbaPredios(ss).getDataRange().getValues();
  for (let i = 1; i < dadosPredios.length; i++) {
    const id = String(dadosPredios[i][0] || "").trim();
    if (id) atuais[id] = {
      andares: Number(dadosPredios[i][4] || 0),
      apartamentos: Number(dadosPredios[i][5] || 0),
      aptosPorAndar: Number(dadosPredios[i][COL_PREDIO_POR_ANDAR - 1] || 0),
      endereco: String(dadosPredios[i][3] || "")
    };
  }

  const pendentes = [];
  const decididas = [];
  for (let i = 1; i < dados.length; i++) {
    const r = dados[i];
    const idPredio = String(r[REV.PREDIO] || "").trim();
    const item = {
      idRevisao: String(r[REV.ID] || ""),
      criadaEm: formatarDataHoraRevisao(r[REV.CRIADA]),
      idPredio: idPredio,
      numeroTerritorio: Number(r[REV.TERR] || 0),
      nomeEdificio: String(r[REV.NOME] || ""),
      endereco: atuais[idPredio] ? atuais[idPredio].endereco : "",
      autor: String(r[REV.AUTOR] || ""),
      antes: { andares: Number(r[REV.ANDARES_ANTES] || 0), aptosPorAndar: Number(r[REV.POR_ANDAR_ANTES] || 0), apartamentos: Number(r[REV.APTOS_ANTES] || 0) },
      proposto: { andares: Number(r[REV.ANDARES] || 0), aptosPorAndar: Number(r[REV.POR_ANDAR] || 0) },
      atual: atuais[idPredio] || null,
      observacao: String(r[REV.OBS] || ""),
      status: String(r[REV.STATUS] || ""),
      revisor: String(r[REV.REVISOR] || ""),
      revisadaEm: formatarDataHoraRevisao(r[REV.REVISADA]),
      motivo: String(r[REV.MOTIVO] || "")
    };
    item.proposto.apartamentos = item.proposto.andares * item.proposto.aptosPorAndar;
    // O cadastro mudou desde a sugestão (como um PR desatualizado em relação à main)
    item.cadastroMudou = Boolean(item.atual && (item.atual.andares !== item.antes.andares ||
      item.atual.aptosPorAndar !== item.antes.aptosPorAndar || item.atual.apartamentos !== item.antes.apartamentos));
    if (item.status === "PENDENTE") pendentes.push(item);
    else if (item.status === "APROVADA" || item.status === "RECUSADA") decididas.push(item);
  }
  return { pendentes: pendentes, decididas: decididas.reverse().slice(0, limiteDecididas || 30) };
}

function revisarCadastroPredioTransacional(usuario, payload) {
  const idRevisao = String((payload && payload.idRevisao) || "").trim();
  const decisao = String((payload && payload.decisao) || "").trim().toUpperCase();
  const motivo = String((payload && payload.motivo) || "").replace(/\s+/g, " ").trim().slice(0, LIMITE_OBS_REVISAO);
  if (!idRevisao || (decisao !== "APROVAR" && decisao !== "RECUSAR")) {
    return respostaJson({ sucesso: false, codigo: 400, erro: "Informe a sugestão e a decisão (aprovar ou recusar)." });
  }

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const abaRev = obterAbaRevisoesPredios(ss, false);
  const revs = abaRev ? abaRev.getDataRange().getValues() : [];
  let linhaRev = -1;
  for (let i = 1; i < revs.length; i++) {
    if (String(revs[i][REV.ID] || "") === idRevisao) { linhaRev = i; break; }
  }
  if (linhaRev < 0) return respostaJson({ sucesso: false, codigo: 404, erro: "Sugestão não encontrada." });
  const rev = revs[linhaRev];
  if (rev[REV.STATUS] !== "PENDENTE") {
    return respostaJson({ sucesso: false, codigo: 409, erro: "Esta sugestão já foi revisada ou substituída por outra mais nova." });
  }

  const idPredio = String(rev[REV.PREDIO] || "").trim();
  const numTerr = String(rev[REV.TERR] || "");
  if (decisao === "APROVAR") {
    const sheet = inicializarOuObterAbaPredios(ss);
    const dados = sheet.getDataRange().getValues();
    let linha = -1;
    for (let i = 1; i < dados.length; i++) {
      if (String(dados[i][0] || "").trim() === idPredio) { linha = i; break; }
    }
    if (linha < 0) return respostaJson({ sucesso: false, codigo: 404, erro: "O prédio desta sugestão não existe mais no cadastro." });
    const andares = inteiroNoIntervalo(rev[REV.ANDARES], 1, LIMITE_ANDARES_PREDIO);
    const porAndar = inteiroNoIntervalo(rev[REV.POR_ANDAR], 1, LIMITE_APTOS_POR_ANDAR);
    if (andares === null || porAndar === null) {
      return respostaJson({ sucesso: false, codigo: 400, erro: "Os números desta sugestão são inválidos." });
    }
    aplicarCadastroPredio(sheet, linha + 1, andares, porAndar);
  }

  abaRev.getRange(linhaRev + 1, REV.STATUS + 1, 1, 5).setValues([[
    decisao === "APROVAR" ? "APROVADA" : "RECUSADA",
    sanitizarCelula(usuario.nome, 120),
    sanitizarCelula(usuario.email, 254),
    new Date(),
    sanitizarCelula(motivo, LIMITE_OBS_REVISAO + 2)
  ]]);
  SpreadsheetApp.flush();
  registrarAuditoria(decisao === "APROVAR" ? "PREDIO_REVISAO_APROVADA" : "PREDIO_REVISAO_RECUSADA",
    usuario.nome, usuario.email, numTerr, "SUCESSO", `${idPredio} (${idRevisao})${motivo ? ": " + motivo : ""}`);

  return respostaJson({
    sucesso: true,
    idRevisao: idRevisao,
    mensagem: decisao === "APROVAR" ? "Sugestão aprovada: cadastro do prédio atualizado." : "Sugestão recusada."
  });
}

/**
 * ============================================================================
 * PONTOS RURAIS (casas/propriedades do interior) — spec 07, fase 2
 * ============================================================================
 * Aba 'PontosRurais': uma linha por ponto (domicílios no mesmo lugar ficam agrupados).
 * - Dados mínimos (LGPD): posição, logradouro, localidade e quantidade de domicílios.
 *   Nenhum nome de morador, atividade ou telefone.
 * - Só quem está com o cartão (ou ADMIN) recebe os pontos na listagem.
 * - "Visitado" por ponto (data). Na devolução, as marcações ficam para o próximo dirigente até
 *   todos os pontos do cartão serem visitados; aí o ciclo recomeça (mesma regra dos prédios).
 * - Carga: o ADMIN importa o JSON gerado por scripts/rurais/importar-pontos-kmz.js pelo painel.
 */
const ABA_PONTOS_RURAIS = "PontosRurais";
const CABECALHO_PONTOS_RURAIS = ["IdPonto", "NumeroTerritorio", "Latitude", "Longitude", "Domicilios", "Logradouro", "Localidade", "VisitadoEm"];
const COL_PONTO_VISITADO = 8;
const LIMITE_PONTOS_IMPORTACAO = 6000;

function obterAbaPontosRurais(ss, criarSeAusente) {
  let sheet = ss.getSheetByName(ABA_PONTOS_RURAIS);
  if (!sheet && criarSeAusente) {
    sheet = ss.insertSheet(ABA_PONTOS_RURAIS);
    sheet.appendRow(CABECALHO_PONTOS_RURAIS);
  }
  return sheet;
}

function formatarDataPonto(valor) {
  if (!valor) return "";
  const ts = extrairTimestamp(valor);
  if (!ts) return String(valor).trim();
  try {
    return Utilities.formatDate(new Date(ts), Session.getScriptTimeZone(), "yyyy-MM-dd");
  } catch (e) {
    return new Date(ts).toISOString().slice(0, 10);
  }
}

/** { numeroTerritorio: [{ idPonto, lat, lng, domicilios, logradouro, localidade, visitadoEm }] } */
function carregarPontosRuraisPorTerritorio(ss, territoriosAtivosSet) {
  const porTerritorio = {};
  const sheet = obterAbaPontosRurais(ss, false);
  if (!sheet) return porTerritorio;
  const dados = sheet.getDataRange().getValues();
  for (let i = 1; i < dados.length; i++) {
    const idPonto = String(dados[i][0] || "").trim();
    const numTerr = String(dados[i][1] || "").trim().replace(/^0+/, "");
    const lat = Number(dados[i][2]), lng = Number(dados[i][3]);
    if (!idPonto || !numTerr || !isFinite(lat) || !isFinite(lng)) continue;
    if (territoriosAtivosSet && !territoriosAtivosSet.has(numTerr)) continue;
    (porTerritorio[numTerr] = porTerritorio[numTerr] || []).push({
      idPonto: idPonto,
      lat: lat,
      lng: lng,
      domicilios: Math.max(1, Number(dados[i][4]) || 1),
      logradouro: String(dados[i][5] || "").trim(),
      localidade: String(dados[i][6] || "").trim(),
      visitadoEm: formatarDataPonto(dados[i][COL_PONTO_VISITADO - 1])
    });
  }
  return porTerritorio;
}

function marcarPontoVisitadoTransacional(usuario, payload) {
  const idPonto = String((payload && payload.idPonto) || "").trim();
  const numTerr = String((payload && payload.numeroTerritorio) || "").trim().replace(/^0+/, "");
  const visitado = Boolean(payload && payload.visitado);
  if (!idPonto || !numTerr) {
    return respostaJson({ sucesso: false, codigo: 400, erro: "Identificador do ponto e território são obrigatórios." });
  }
  const validacao = validarPosseParaProgresso(usuario, numTerr);
  if (validacao.erro) return validacao.erro;

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = obterAbaPontosRurais(ss, false);
  const dados = sheet ? sheet.getDataRange().getValues() : [];
  for (let i = 1; i < dados.length; i++) {
    if (String(dados[i][0] || "").trim() !== idPonto) continue;
    if (String(dados[i][1] || "").trim().replace(/^0+/, "") !== numTerr) {
      return respostaJson({ sucesso: false, codigo: 403, erro: "Este ponto não pertence ao território informado." });
    }
    const hoje = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd");
    sheet.getRange(i + 1, COL_PONTO_VISITADO).setValue(visitado ? hoje : "");
    SpreadsheetApp.flush();
    registrarAuditoria(visitado ? "PONTO_VISITADO" : "PONTO_DESMARCADO", usuario.nome, usuario.email, numTerr, "SUCESSO", idPonto);
    return respostaJson({
      sucesso: true,
      idPonto: idPonto,
      numeroTerritorio: Number(numTerr),
      visitado: visitado,
      visitadoEm: visitado ? hoje : "",
      mensagem: visitado ? "Casa marcada como visitada." : "Marcação da casa removida."
    });
  }
  return respostaJson({ sucesso: false, codigo: 404, erro: "Ponto não encontrado." });
}

/** Na devolução: se todos os pontos do cartão foram visitados, recomeça o ciclo. */
function encerrarCicloPontosNaDevolucao(ss, numeroTerritorio) {
  const resumo = { totalPontos: 0, pontosVisitados: 0, cicloPontosCompleto: false };
  try {
    const numAlvo = String(numeroTerritorio || "").trim().replace(/^0+/, "");
    const sheet = obterAbaPontosRurais(ss, false);
    if (!sheet) return resumo;
    const dados = sheet.getDataRange().getValues();
    const linhas = [];
    for (let i = 1; i < dados.length; i++) {
      if (String(dados[i][1] || "").trim().replace(/^0+/, "") !== numAlvo || !String(dados[i][0] || "").trim()) continue;
      linhas.push(i + 1);
      resumo.totalPontos++;
      if (dados[i][COL_PONTO_VISITADO - 1]) resumo.pontosVisitados++;
    }
    resumo.cicloPontosCompleto = resumo.totalPontos > 0 && resumo.pontosVisitados === resumo.totalPontos;
    if (resumo.cicloPontosCompleto) {
      for (const linha of linhas) sheet.getRange(linha, COL_PONTO_VISITADO).setValue("");
    }
  } catch (e) {
    Logger.log("Aviso ao encerrar ciclo de pontos rurais: " + e.message);
  }
  return resumo;
}

/** Valida um ponto vindo da importação; devolve a linha da planilha ou null. */
function normalizarPontoImportado(p, ativos) {
  if (!p || typeof p !== "object") return null;
  const id = String(p.id || "").trim().toUpperCase();
  const terr = String(p.terr || "").trim().replace(/^0+/, "");
  const lat = Number(p.lat), lng = Number(p.lng), dom = Number(p.dom || 1);
  if (!/^PR[0-9A-Z]{4,12}$/.test(id) || !terr || (ativos && !ativos.has(terr))) return null;
  // Região da congregação (sudoeste do Paraná), com folga
  if (!(lat > -27 && lat < -25 && lng > -54 && lng < -51)) return null;
  if (!Number.isInteger(dom) || dom < 1 || dom > 99) return null;
  const texto = v => sanitizarCelula(String(v || "").replace(/\s+/g, " ").trim().slice(0, 80), 82);
  return [id, Number(terr), Math.round(lat * 1e6) / 1e6, Math.round(lng * 1e6) / 1e6, dom, texto(p.log), texto(p.loc), ""];
}

/**
 * Substitui a aba PontosRurais pelos pontos enviados, preservando "VisitadoEm" dos pontos
 * que continuam (mesmo IdPonto). Recusa tudo se algum ponto for inválido.
 */
function importarPontosRuraisAdmin(usuario, payload) {
  const lista = payload && payload.pontos;
  if (!Array.isArray(lista) || !lista.length || lista.length > LIMITE_PONTOS_IMPORTACAO) {
    return respostaJson({ sucesso: false, codigo: 400, erro: `Envie de 1 a ${LIMITE_PONTOS_IMPORTACAO} pontos.` });
  }
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const ativos = new Set(listarTodosTerritoriosConsolidados(usuario).map(t => String(t.numero)));

  const linhas = [];
  const ids = {};
  for (let i = 0; i < lista.length; i++) {
    const linha = normalizarPontoImportado(lista[i], ativos);
    if (!linha) return respostaJson({ sucesso: false, codigo: 400, erro: `Ponto inválido na posição ${i + 1} (identificador, território, coordenadas ou domicílios).` });
    if (ids[linha[0]]) return respostaJson({ sucesso: false, codigo: 400, erro: `Identificador repetido: ${linha[0]}.` });
    ids[linha[0]] = true;
    linhas.push(linha);
  }

  const sheet = obterAbaPontosRurais(ss, true);
  const anteriores = {};
  const dados = sheet.getDataRange().getValues();
  for (let i = 1; i < dados.length; i++) {
    const id = String(dados[i][0] || "").trim();
    if (id && dados[i][COL_PONTO_VISITADO - 1]) anteriores[id] = dados[i][COL_PONTO_VISITADO - 1];
  }
  let preservados = 0;
  for (const linha of linhas) {
    if (anteriores[linha[0]]) { linha[COL_PONTO_VISITADO - 1] = anteriores[linha[0]]; preservados++; }
  }

  sheet.clearContents();
  sheet.getRange(1, 1, linhas.length + 1, CABECALHO_PONTOS_RURAIS.length).setValues([CABECALHO_PONTOS_RURAIS].concat(linhas));
  SpreadsheetApp.flush();
  const territorios = Object.keys(linhas.reduce((m, l) => { m[l[1]] = 1; return m; }, {})).length;
  registrarAuditoria("PONTOS_RURAIS_IMPORTADOS", usuario.nome, usuario.email, "-", "SUCESSO",
    `${linhas.length} ponto(s) em ${territorios} território(s); ${preservados} visita(s) preservada(s)`);
  return respostaJson({
    sucesso: true,
    total: linhas.length,
    territorios: territorios,
    visitasPreservadas: preservados,
    mensagem: `${linhas.length} ponto(s) importado(s) em ${territorios} território(s).`
  });
}

const PREDIOS_SEMENTE_NORTE = [
  ["PRD-206",32,"Residencial Leoni","Rua Tapejara, 314",6,0,"EXTERNO","PEDE_NUM_APTO","",-26.222283,-52.674172],
  ["PRD-207",32,"Ed. Luiza","Rua Tapejara, 320",4,0,"EXTERNO","EXIGE_CODIGO","",-26.222238,-52.674189],
  ["PRD-208",32,"Ed. Ana Luiza","Trav. Tapejara, 346",7,0,"EXTERNO","SEM_ACESSO,EXIGE_CODIGO","",-26.223348,-52.673036],
  ["PRD-209",32,"Ed. Maria Maria","Rua Tapajós, 827",4,0,"NAO_INFORMADO","DOIS_BLOCOS","",-26.221815,-52.673145],
  ["PRD-212",32,"Residencial Delta","Rua Tapajós, 656",7,0,"EXTERNO","SEM_ACESSO,EXIGE_CODIGO","",-26.222576,-52.672972],
  ["PRD-019",3,"Condomínio do Ed Resid e Com Osvaldo Pia","Rua Tapajós, 250",4,10,"NAO_INFORMADO","","Sobre a Quitanda do Aroma",-26.224679,-52.672422],
  ["PRD-021",3,"Edificio da Raffer","Rua Itabira, 1343",4,0,"NAO_INFORMADO","","",-26.224126,-52.671824],
  ["PRD-022",3,"Edificio Frei Policarpio","Rua Itabira, 1315",19,39,"EXTERNO","SEM_ACESSO","",-26.224203,-52.672054],
  ["PRD-023",65,"Ed. Ponto Nobre","Rua Caramuru, 700",7,28,"EXTERNO","SEM_ACESSO","",-26.224826,-52.674908],
  ["PRD-024",3,"Edificio Awada","Avenida Tupi, 2000",4,26,"SEM_INTERFONE","COM_ACESSO","Sobre a barbearia",-26.222718,-52.671491],
  ["PRD-025",3,"Condominio Galeazzi","Rua Tapir, 1212",2,1,"EXTERNO","","Ao lado da Galeazzi",-26.223008,-52.672113],
  ["PRD-026",3,"Residencial Awada","Rua Itabira, 1183",0,12,"EXTERNO","SEM_ACESSO","Sobre a lotérica",-26.224735,-52.673355],
  ["PRD-027",65,"Ed. Ulisses Roldo","Rua Caramuru, 678",3,6,"EXTERNO","SEM_ACESSO","",-26.225218,-52.674673],
  ["PRD-196",65,"Edifício s/ nome","Rua Guarani, 830",6,0,"EXTERNO","SEM_ACESSO,EXIGE_CODIGO","Sobre a Parzianello Materiais de Construção",-26.222576,-52.675062],
  ["PRD-203",3,"Ed. Octaviano Marcante","Rua Tapejara, 36",10,0,"NAO_INFORMADO","PEDE_NUM_APTO","Ao lado do nº 61",-26.223702,-52.673624],
  ["PRD-204",3,"Resid. Janes Tomazi Piacentini","Rua Tapejara, 61",9,0,"EXTERNO","SEM_ACESSO,EXIGE_CODIGO","",-26.223702,-52.673624],
  ["PRD-205",3,"Residencial Sonté","Rua Tapejara, 138",4,0,"EXTERNO","SEM_ACESSO,EXIGE_CODIGO","",-26.223702,-52.673624],
  ["PRD-210",32,"Edificio Bruno Ceni","Rua Tapajós, 460",5,0,"EXTERNO","SEM_ACESSO,EXIGE_CODIGO","",-26.223247,-52.672787],
  ["PRD-211",3,"Ed. Aldemar A. Cattuci","Rua Tapajós, 513",4,0,"EXTERNO","SEM_ACESSO,EXIGE_CODIGO","",-26.223341,-52.672762],
  ["PRD-028",65,"Prédio Comercial (Salão)","Rua Caramuru, 741",3,0,"EXTERNO","SEM_ACESSO","Sobre o Salão de Beleza",-26.224576,-52.675058],
  ["PRD-029",65,"Predio Balbinotti","Rua Caramuru, 913",3,1,"EXTERNO","SEM_ACESSO","",-26.223204,-52.675883],
  ["PRD-030",65,"Edifício s/ nome","Rua Caramuru, 687",3,3,"EXTERNO","SEM_ACESSO","",-26.22507,-52.674762],
  ["PRD-031",2,"Residencial","Rua Tapir, 785",1,1,"SEM_INTERFONE","SEM_ACESSO","",-26.224879,-52.676074],
  ["PRD-032",2,"Residencial","Rua Tapir, 623",4,2,"EXTERNO","SEM_ACESSO","",-26.225699,-52.677764],
  ["PRD-033",38,"Edifício s/ nome","Rua Itabira, 1121",1,1,"EXTERNO","SEM_ACESSO","",-26.224992,-52.673859],
  ["PRD-034",38,"Edifício s/ nome","Rua Itabira, 939",1,2,"EXTERNO","SEM_ACESSO","",-26.225245,-52.67439],
  ["PRD-035",38,"Residencial","Rua Itabira, 1099",3,0,"EXTERNO","SEM_ACESSO","Sobre a Mecânica Pagnoncelli",-26.225122,-52.67413],
  ["PRD-036",2,"Predio Esquina","Rua Tamoio, 1013",1,0,"SEM_INTERFONE","SEM_ACESSO","",-26.225287,-52.676078],
  ["PRD-037",2,"Residencial Vitória","Rua Tamoio, 1200",3,2,"EXTERNO","SEM_ACESSO","",-26.223794,-52.677041],
  ["PRD-228",2,"Residencial Alphaville","Rua Tapir, 833",5,0,"EXTERNO","EXIGE_CODIGO,DOIS_BLOCOS","",-26.224668,-52.675644],
  ["PRD-229",2,"Edifício Monteiro Lobato","Avenida Brasil, 942",5,3,"EXTERNO","EXIGE_CODIGO,COM_CAMERA,DOIS_BLOCOS","",-26.225635,-52.677132],
  ["PRD-230",2,"Edifício Vasti","Avenida Brasil, 890",8,15,"EXTERNO","COM_CAMERA","",-26.226026,-52.676898],
  ["PRD-231",38,"Residencial Porto Vitória","Rua Tamoio, 934",8,4,"EXTERNO","COM_CAMERA","",-26.22603,-52.675648],
  ["PRD-236",38,"Edifício s/ nome","Rua Itabira, 1115",4,0,"EXTERNO","","",-26.225017,-52.673911],
  ["PRD-238",65,"Edifício s/ nome","Rua Caramuru, 709",9,0,"EXTERNO","SEM_ACESSO","",-26.224771,-52.674941],
  ["PRD-038",2,"Resid. Otavio Bezzinatto","Rua Osvaldo Aranha, 125",3,3,"EXTERNO","SEM_ACESSO","",-26.223371,-52.677049],
  ["PRD-240",2,"Edifício Tarsila do Amaral","Rua Tamoio, 1302",6,0,"EXTERNO","COM_CAMERA","",-26.222981,-52.677672],
  ["PRD-223",12,"Residencial Polarys","Rua Tocantins, 3435",9,0,"EXTERNO","SEM_ACESSO","",-26.217108,-52.670296],
  ["PRD-242",12,"Residencial Dona Alexandrina","Rua Assis Brasil, 650",4,4,"EXTERNO","SEM_ACESSO,PEDE_NUM_APTO","",-26.218662,-52.671957],
  ["PRD-243",48,"Edifício s/ nome","Rua Nereu Ramos, 631",4,16,"EXTERNO","SEM_ACESSO","",-26.216857,-52.671438],
  ["PRD-222",12,"Resid. Luciano de Souza","Rua Tocantins, 3265",8,0,"EXTERNO","SEM_ACESSO","",-26.21835,-52.669758],
  ["PRD-225",79,"Residencial Cecília Digo","Rua Silveira Martins, 247",8,0,"EXTERNO","","",-26.221042,-52.669831],
  ["PRD-226",78,"Edifício s/ nome","Rua Brasília, 193",4,0,"EXTERNO","","",-26.22125,-52.66633],
  ["PRD-227",13,"Edifício Dona Cesira","Rua Salgado Filho, 230",13,0,"EXTERNO","PORTARIA","",-26.220318,-52.666131],
  ["PRD-001",3,"Predio Hadatur","Rua Tapir, 1967",2,6,"SEM_INTERFONE","ACESSO_RESTRITO","Prédio da Agência Hadatur",-26.222779,-52.671623],
  ["PRD-002",3,"Edifício Imperatriz","Av. Tupi, 1997",11,61,"EXTERNO","SEM_ACESSO,COM_CAMERA","",-26.222718,-52.671491],
  ["PRD-003",3,"Edificio Av Central","Av. Tupi, 2015",11,0,"EXTERNO","","",-26.222718,-52.671491],
  ["PRD-004",35,"Prédio Piacentinp","Rua Itabira",0,1,"SEM_INTERFONE","","",-26.223912,-52.669817],
  ["PRD-006",35,"Prédio Três Marias","Rua Itabira",10,3,"EXTERNO","COM_ACESSO,COM_CAMERA","",-26.22393,-52.669671],
  ["PRD-007",48,"Ed. Rio Tãmisa","Rua Carlos Roberto Carraro, 50",4,16,"NAO_INFORMADO","","",-26.215212,-52.670188],
  ["PRD-008",78,"Edifício Bella Citta","Rua Tocantins, 2740",7,4,"EXTERNO","SEM_ACESSO,EXIGE_CODIGO","",-26.221477,-52.669537],
  ["PRD-009",24,"Edifício Ômega","Rua Itabira, 1565",6,0,"EXTERNO","SEM_ACESSO,COM_CAMERA","",-26.223895,-52.670501],
  ["PRD-010",78,"Residencial Montese","Rua Tocantins, 2708",7,0,"EXTERNO","SEM_ACESSO,COM_CAMERA","",-26.221623,-52.669561],
  ["PRD-011",24,"Ed. Dalla Costa","Rua Itabira, 1695",1,1,"NAO_INFORMADO","","",-26.2239,-52.669931],
  ["PRD-012",14,"Prédio Esquina","Rua Aimoré, 1011",1,4,"NAO_INFORMADO","","Em frente ao Ed. Ana Terra",-26.222402,-52.667516],
  ["PRD-013",35,"Ed. ...prina B.","Rua Itabira",0,4,"EXTERNO","COM_ACESSO","",-26.22393,-52.669671],
  ["PRD-014",24,"Ed. Siena","Rua Itabira",4,8,"SEM_INTERFONE","SEM_ACESSO","",-26.223889,-52.670128],
  ["PRD-015",3,"Prédio sem nome","Rua Itabira, 1143",0,3,"EXTERNO","COM_ACESSO,COM_CAMERA","",-26.224901,-52.673667],
  ["PRD-016",38,"Residencial Ana Terra","Rua Itabira, 1020",7,14,"NAO_INFORMADO","","",-26.225161,-52.674212],
  ["PRD-017",35,"Ed. Angela","Rua Itabira, 1789",4,0,"NAO_INFORMADO","","",-26.223903,-52.669885],
  ["PRD-018",24,"Ed. Rio Sena","Ladeira do Beto, 67",4,48,"EXTERNO","ACESSO_RESTRITO,PEDE_NUM_APTO,TRES_BLOCOS","",-26.223346,-52.669833],
  ["PRD-039",24,"Ed. Fanser Modas","Rua Itabira, 1488",2,6,"EXTERNO","PEDE_NUM_APTO","Fundos nº 1488 (frente p/ Av. Tupi)",-26.223902,-52.670987],
  ["PRD-040",24,"Ed. Maria Angelica","Rua Itabira, 1522",8,24,"EXTERNO","SEM_ACESSO,PEDE_NUM_APTO","",-26.223899,-52.670772],
  ["PRD-041",24,"Ed. Lucia","Rua Itabira, 1532",3,12,"EXTERNO","SEM_ACESSO","",-26.223898,-52.670709],
  ["PRD-042",24,"R. Treviso (?)","Rua Itabira, 1680",3,0,"EXTERNO","SEM_ACESSO","",-26.223895,-52.670003],
  ["PRD-043",24,"R. Piacenza","Rua Itabira, 1650",7,0,"EXTERNO","SEM_ACESSO,COM_CAMERA","",-26.223889,-52.670109],
  ["PRD-045",24,"R. Milano","Rua Itabira, 1700",3,0,"EXTERNO","SEM_ACESSO","",-26.223901,-52.669906],
  ["PRD-046",35,"E. Monte Morió","Rua Itabira, 1730",4,0,"EXTERNO","SEM_ACESSO","",-26.223903,-52.669885],
  ["PRD-047",35,"Edifício Imola","Rua Jaciretã, 240",4,8,"EXTERNO","SEM_ACESSO","",-26.224971,-52.668445],
  ["PRD-048",35,"Residencial Verona","Rua Jaciretã, 232",5,0,"EXTERNO","SEM_ACESSO,EXIGE_CODIGO","",-26.224978,-52.668374],
  ["PRD-049",34,"Residencial Florence","Rua Ibiporã, 907",5,11,"NAO_INFORMADO","SEM_ACESSO","",-26.225937,-52.668365],
  ["PRD-050",34,"Edifício Mônaco","Rua Ibiporã, 913",4,8,"EXTERNO","SEM_ACESSO","",-26.225931,-52.668418],
  ["PRD-051",72,"Residencial Torino","Rua Ibiporã, 1091",3,14,"EXTERNO","SEM_ACESSO","",-26.22614,-52.666604],
  ["PRD-052",72,"Residencial Toscana","Rua Ibiporã, 1151",3,23,"EXTERNO","SEM_ACESSO","",-26.226207,-52.666013],
  ["PRD-053",72,"Residencial Taurus","Rua Tupinambá, 182",7,0,"EXTERNO","SEM_ACESSO,EXIGE_CODIGO","",-26.225194,-52.665701],
  ["PRD-054",72,"Edifício s/ nome","Rua Tupinambá",3,0,"SEM_INTERFONE","SEM_ACESSO","Sobre o Sublime Pilates",-26.225105,-52.665689],
  ["PRD-056",35,"Bellario I","Rua Itabira, 1770",6,24,"EXTERNO","SEM_ACESSO,EXIGE_CODIGO","",-26.223903,-52.669885],
  ["PRD-057",35,"Bellario II","Rua Itabira, 1778",3,24,"EXTERNO","SEM_ACESSO,EXIGE_CODIGO","",-26.223903,-52.669885],
  ["PRD-058",35,"Predio Maqsom","Rua Itabira",2,0,"EXTERNO","","",-26.224043,-52.668556],
  ["PRD-059",72,"Ed. Residencial Petra","Rua Itapuã, 961",7,0,"EXTERNO","INTERFONE_DIGITAL","",-26.225158,-52.666845],
  ["PRD-060",34,"Ed. Dona Frida","Rua Ibiporã, 983",4,8,"EXTERNO","","",-26.225986,-52.667907],
  ["PRD-061",35,"Ed. condomínio Araucária","Rua Aimoré, 90",3,14,"EXTERNO","","",-26.224834,-52.66787],
  ["PRD-062",35,"D. Champs Elicés","Rua Jaciretã, 346",4,0,"EXTERNO","EXIGE_CODIGO","",-26.224978,-52.668374],
  ["PRD-063",35,"Ed. Porto Belo","Rua Jaciretã, 170",4,8,"NAO_INFORMADO","PEDE_NUM_APTO","",-26.224934,-52.6688],
  ["PRD-064",24,"Residencial Palermo","Rua Itabira, 1630",6,0,"EXTERNO","EXIGE_CODIGO","",-26.223889,-52.670109],
  ["PRD-065",35,"Residencial Acopillco","Rua Itabira",15,0,"EXTERNO","","",-26.224043,-52.668556],
  ["PRD-066",35,"Ed. Vitória Piassa","Rua Tocantins, 2362",3,0,"SEM_INTERFONE","SEM_ACESSO","",-26.224579,-52.669969],
  ["PRD-067",35,"Ed. Jatobá","Rua Tocantins, 2396",7,0,"NAO_INFORMADO","COM_CAMERA","",-26.224285,-52.669932],
  ["PRD-068",35,"Condominio Ettore","Rua Goianazes, 625",8,0,"EXTERNO","PEDE_NUM_APTO","",-26.224696,-52.668921],
  ["PRD-069",35,"Ed. Luiz Parzianello","Rua Goianazes, 599",5,0,"NAO_INFORMADO","","",-26.224608,-52.66891],
  ["PRD-071",24,"Edifício s/ nome","Rua Ibiporã, 688",3,0,"SEM_INTERFONE","SEM_ACESSO","",-26.225669,-52.67099],
  ["PRD-072",24,"Edifício s/ nome","Rua Ibiporã, 676",0,1,"EXTERNO","","Esquina c/ Av. Tupi (sobre a loja Brincarão)",-26.225657,-52.671119],
  ["PRD-073",34,"Resid. Barancelli","Rua Ibiporã, 784",6,32,"EXTERNO","PEDE_NUM_APTO","",-26.225771,-52.66991],
  ["PRD-074",24,"Edifício s/ nome","Rua Ibiporã, 742",3,8,"EXTERNO","SEM_ACESSO,PEDE_NUM_APTO","Sobre a loja Intermezzo",-26.225722,-52.670408],
  ["PRD-075",3,"Edifício s/ nome","Rua Itabira, 1266",1,0,"NAO_INFORMADO","COM_ACESSO","Sobre clínica odontológica",-26.224354,-52.672509],
  ["PRD-076",38,"Prédio Pastelaria","Rua Caramuru, 566",1,0,"SEM_INTERFONE","SEM_ACESSO","",-26.226103,-52.674149],
  ["PRD-078",38,"Edificio Rostirola","Rua Caramuru, 586",6,9,"EXTERNO","","",-26.225887,-52.674277],
  ["PRD-079",38,"Edificio Monte Oliveiras","Rua Caramuru, 596",8,0,"EXTERNO","SEM_ACESSO","",-26.225783,-52.674338],
  ["PRD-080",38,"Edificio Aurea","Rua Caramuru, 650",3,7,"EXTERNO","","",-26.22547,-52.674523],
  ["PRD-081",3,"Prédio Chilli Beans","Rua Guarani, 425",3,0,"NAO_INFORMADO","SEM_ACESSO","",-26.225078,-52.673548],
  ["PRD-085",3,"Ed. Alberto Carlos Menosso","Rua Ibiporã, 421",2,2,"EXTERNO","SEM_ACESSO,PEDE_NUM_APTO","",-26.225557,-52.672162],
  ["PRD-086",3,"Prédio Lacqua di Fiori","Rua Ibiporã, 310",1,1,"NAO_INFORMADO","SEM_ACESSO","Entrada lateral (Ed. Atelier Elisa)",-26.225557,-52.672162],
  ["PRD-087",3,"Lojão Sudoeste","Rua Guarani, 365",3,0,"NAO_INFORMADO","COM_ACESSO","Acesso pela escadaria lateral",-26.225579,-52.673245],
  ["PRD-088",3,"Edifício s/ nome","Rua Tapajós, 107",4,8,"EXTERNO","SEM_ACESSO","",-26.225517,-52.6722],
  ["PRD-089",3,"Edifício s/ nome","Rua Ibiporã, 534",1,1,"NAO_INFORMADO","SEM_ACESSO","Sobre a Brasil Cacau",-26.225557,-52.672162],
  ["PRD-090",3,"Edifício s/ nome","Rua Ibiporã, 490",1,1,"NAO_INFORMADO","COM_ACESSO","Sobre a loja Hering",-26.225557,-52.672162],
  ["PRD-091",3,"Edifício s/ nome","Rua Ibiporã, 512",1,1,"SEM_INTERFONE","SEM_ACESSO","Em frente ao O Boticário",-26.225557,-52.672162],
  ["PRD-092",3,"Ed. João Viganó","Rua Tapajós, 104",3,20,"EXTERNO","SEM_ACESSO","",-26.225532,-52.672196],
  ["PRD-093",39,"Residencial Picolo","Avenida Tupi, 2538",3,0,"EXTERNO","SEM_ACESSO,PEDE_NUM_APTO","",-26.228937,-52.671616],
  ["PRD-094",3,"Loja Colombo","Avenida Tupi",3,0,"EXTERNO","SEM_ACESSO,PEDE_NUM_APTO","Sobre a Loja Colombo",-26.226493,-52.67133],
  ["PRD-095",3,"Prédio Boccata","Rua Itabira, 1272",1,1,"SEM_INTERFONE","SEM_ACESSO","Sobre a Boccata",-26.224319,-52.672405],
  ["PRD-096",3,"Edifício s/ nome","Rua Tapajós, 205",1,0,"SEM_INTERFONE","SEM_ACESSO","Sobre a loja de música",-26.225081,-52.672316],
  ["PRD-097",3,"Predio Dentistas","Rua Tapajós, 219",4,0,"SEM_INTERFONE","SEM_ACESSO","Edifício de consultórios odontológicos",-26.224956,-52.672349],
  ["PRD-098",3,"Edifício s/ nome","Avenida Tupi, 141",13,12,"EXTERNO","COM_ACESSO","Em frente à praça",-26.224395,-52.67123],
  ["PRD-195",3,"Prédio Conti Joias","Rua Guarani, 422",4,7,"EXTERNO","SEM_ACESSO","",-26.225103,-52.673533],
  ["PRD-213",3,"Edifício s/ nome","Rua Tapajós, 200",4,6,"NAO_INFORMADO","COM_ACESSO","Prédio da Olímpica Esportes",-26.225125,-52.672304],
  ["PRD-214",3,"Ed. Tapajós","Rua Tapajós, 222",8,18,"EXTERNO","SEM_ACESSO","",-26.224929,-52.672356],
  ["PRD-215",3,"Residencial Bodanese","Avenida Tupi, 2368",7,24,"EXTERNO","SEM_ACESSO","",-26.226634,-52.67135],
  ["PRD-216",3,"Ed. Center Ville","Avenida Tupi, 2200",6,0,"NAO_INFORMADO","","Prédio da Icon",-26.224931,-52.671228],
  ["PRD-246",3,"Edifício s/ nome","Rua Tapajós, 206",3,6,"EXTERNO","SEM_ACESSO","Sobre a sorveteria DG Pop",-26.225072,-52.672318],
  ["PRD-100",38,"Residencial Alpha","Rua Itabira, 1100",8,0,"EXTERNO","SEM_ACESSO,EXIGE_CODIGO","",-26.225122,-52.67413],
  ["PRD-102",38,"Residencial Monte Sião","Rua Tamoio, 900",9,0,"EXTERNO","SEM_ACESSO,EXIGE_CODIGO","",-26.226383,-52.675427],
  ["PRD-103",38,"Residencial Monte Sinai","Rua Tamoio, 836",9,0,"EXTERNO","SEM_ACESSO,EXIGE_CODIGO","",-26.226992,-52.675053],
  ["PRD-104",38,"Edifício Via Duomo","Rua Tamoio, 845",4,0,"EXTERNO","SEM_ACESSO,EXIGE_CODIGO","",-26.226921,-52.675093],
  ["PRD-105",38,"Edifício Tamoio","Rua Tamoio, 857",4,8,"EXTERNO","SEM_ACESSO","",-26.22683,-52.675148],
  ["PRD-106",38,"Resid. Monte Morida","Rua Tamoio, 865",10,0,"EXTERNO","SEM_ACESSO,EXIGE_CODIGO","",-26.226747,-52.6752],
  ["PRD-107",62,"Edifício Golden Park","Avenida Brasil, 720",3,0,"EXTERNO","SEM_ACESSO,EXIGE_CODIGO","",-26.227316,-52.676144],
  ["PRD-108",62,"Ed. Monte Tabor","Avenida Brasil, 736",4,0,"EXTERNO","SEM_ACESSO","",-26.227193,-52.676215],
  ["PRD-109",62,"Resid. Monte Carmelo","Avenida Brasil, 746",11,0,"EXTERNO","EXIGE_CODIGO,DOIS_BLOCOS","Torre 1",-26.227116,-52.67626],
  ["PRD-110",62,"Resid. Monte Hermon","Avenida Brasil, 756",11,0,"EXTERNO","EXIGE_CODIGO,DOIS_BLOCOS","Torre 2",-26.22704,-52.676304],
  ["PRD-111",62,"Edifício s/ nome","Avenida Brasil, 773",3,0,"EXTERNO","COM_ACESSO,EXIGE_CODIGO","",-26.22691,-52.676379],
  ["PRD-112",62,"Edifício Villa Realli","Avenida Brasil, 757",4,36,"EXTERNO","SEM_ACESSO","",-26.227032,-52.676308],
  ["PRD-113",38,"Condomínio Edifício Imperio do Sol","Rua Caramuru, 599",11,0,"EXTERNO","SEM_ACESSO,EXIGE_CODIGO","Sobre a Barbearia Don Ferdinando",-26.225764,-52.674349],
  ["PRD-114",38,"Edifício s/ nome","Rua Caramuru, 623",3,4,"EXTERNO","SEM_ACESSO","Sobre o Empório do Pão",-26.225614,-52.674438],
  ["PRD-115",38,"Edf Estilo Construçoes","Rua Caramuru, 635",3,2,"EXTERNO","COM_ACESSO","",-26.225539,-52.674483],
  ["PRD-116",3,"Resid. Albino Franciosi","Rua Ibiporã, 101",5,0,"EXTERNO","SEM_ACESSO","",-26.225557,-52.672162],
  ["PRD-117",3,"Residencial Ibiporã","Rua Ibiporã, 181",7,0,"EXTERNO","SEM_ACESSO,EXIGE_CODIGO","",-26.225557,-52.672162],
  ["PRD-118",3,"Liberty Center","Rua Ibiporã, 283",4,24,"EXTERNO","SEM_ACESSO","",-26.225557,-52.672162],
  ["PRD-217",39,"Edifício s/ nome","Rua Tamoio, s/n",9,36,"NAO_INFORMADO","","",-26.228101,-52.674421],
  ["PRD-218",39,"Condominio Iguatemi","Rua Tamoio, s/n",7,28,"EXTERNO","SEM_ACESSO","",-26.228078,-52.674436],
  ["PRD-219",62,"Ed. Fornari","Rua Ibiporã, s/n",7,28,"EXTERNO","SEM_ACESSO","",-26.226928,-52.675212],
  ["PRD-244",38,"Edifício s/ nome","Rua Caramuru, 495",3,12,"EXTERNO","SEM_ACESSO","Sobre a loja Tralalá",-26.226547,-52.673877],
  ["PRD-232",1,"Edifício s/ nome","Rua Argentina, 2",8,8,"EXTERNO","EXIGE_CODIGO","",-26.228133,-52.678051],
  ["PRD-249",1,"Edifício Vila Veneza","Rua Argentina, 147",3,8,"EXTERNO","","",-26.228664,-52.678258],
  ["PRD-250",7,"Edifício Vila Veneza","Rua Argentina, 229",3,12,"EXTERNO","COM_ACESSO","",-26.229381,-52.67855],
  ["PRD-251",7,"Edifício s/ nome","Rua Chile, 94",3,3,"EXTERNO","EXIGE_CODIGO","",-26.228627,-52.678993],
  ["PRD-253",43,"Residencial Miraggio","Rua Vicente Machado, 191",3,0,"EXTERNO","EXIGE_CODIGO,COM_CAMERA","",-26.23154,-52.685184],
  ["PRD-235",62,"Edifício s/ nome","Rua Itabira, 649",4,4,"NAO_INFORMADO","SEM_ACESSO","",-26.226814,-52.677693],
  ["PRD-239",2,"Edifício José Nacir","Rua Paraná, 1077",4,0,"EXTERNO","SEM_ACESSO","",-26.226456,-52.678084],
  ["PRD-252",80,"Edifício s/ nome","Travessa José Rodrigues Pinto, 172",3,6,"EXTERNO","EXIGE_CODIGO","",-26.227037,-52.679396],
  ["PRD-121",54,"Residencial Efeso","Rua Nelson Germardt, 77",5,5,"EXTERNO","","Bloco 3",-26.211072,-52.688137],
  ["PRD-122",54,"Condominio","Rua Nelson Germardt, 105",6,6,"EXTERNO","","",-26.211066,-52.688143],
  ["PRD-123",54,"Condominio","Rua Nelson Germardt, 131",6,6,"EXTERNO","","",-26.210993,-52.688148],
  ["PRD-124",54,"Resid. Sophalara Pelinson","Rua Ademi Conico, 87",0,4,"NAO_INFORMADO","COM_ACESSO","Rua sem saída",-26.211177,-52.690203],
  ["PRD-125",54,"Res. Jerusalém Bloco III","Rua Clevelândia, 1014",0,0,"EXTERNO","SEM_ACESSO,PEDE_NUM_APTO","",-26.210046,-52.698717],
  ["PRD-126",54,"Condominio Sobrado","Rua Clevelândia, 1163",0,2,"NAO_INFORMADO","","",-26.210063,-52.699044],
  ["PRD-127",54,"Condominio S/N","Rua Clevelândia, 1230",0,2,"EXTERNO","","Sobre o mercado Zanela",-26.210059,-52.69896],
  ["PRD-128",54,"Residencial Betez","Rua Campo Seguro",0,20,"EXTERNO","SEM_ACESSO,CONDOMINIO_CASAS","",-26.209571,-52.698975],
  ["PRD-129",54,"Residencial Jerusalém I","Rua Campo Seguro, 83",0,0,"EXTERNO","SEM_ACESSO","",-26.209568,-52.698892],
  ["PRD-130",54,"Residencial Jerusalém II","Rua Campo Seguro, 75",0,0,"EXTERNO","SEM_ACESSO","",-26.209568,-52.698892],
  ["PRD-131",55,"Condominio","Rua José Fraron, 959",0,10,"EXTERNO","SEM_ACESSO,EXIGE_CODIGO","",-26.207347,-52.690089],
  ["PRD-132",54,"Residencial","R. Maria Martino Levesso, 186",0,4,"EXTERNO","SEM_ACESSO","",-26.208019,-52.690503],
  ["PRD-134",52,"Condominio S/N","Rua Vinicius de Moraes, 391",0,4,"SEM_INTERFONE","COM_ACESSO","",-26.211679,-52.685831],
  ["PRD-135",52,"Condominio S/N","Rua José Tato, 552",0,5,"EXTERNO","SEM_ACESSO,CONDOMINIO_CASAS","",-26.211808,-52.683238],
  ["PRD-136",52,"Condominio S/N","Rua Joaquim Nabuco, 440",0,6,"SEM_INTERFONE","SEM_ACESSO,CONDOMINIO_CASAS","",-26.211644,-52.684949],
  ["PRD-137",52,"Condominio S/N","Rua Joaquim Nabuco, 25",0,5,"SEM_INTERFONE","SEM_ACESSO,CONDOMINIO_CASAS","",-26.21156,-52.684945],
  ["PRD-138",52,"Condominio S/N","Rua Joaquim Nabuco, 35",0,0,"SEM_INTERFONE","SEM_ACESSO,CONDOMINIO_CASAS","",-26.211476,-52.68494],
  ["PRD-139",52,"Condominio S/N","Rua Joaquim Nabuco, 39",0,0,"SEM_INTERFONE","SEM_ACESSO,CONDOMINIO_CASAS","",-26.211392,-52.684936],
  ["PRD-140",52,"Condominio S/N","Rua Joaquim Nabuco, 45",0,0,"SEM_INTERFONE","SEM_ACESSO,CONDOMINIO_CASAS","",-26.211886,-52.684961],
  ["PRD-141",52,"Condominio S/N","Rua Joaquim Nabuco, 109",0,0,"SEM_INTERFONE","COM_ACESSO,CONDOMINIO_CASAS","",-26.211813,-52.684959],
  ["PRD-142",52,"Condominio Castel Verde","Rua Joaquim Nabuco, 385",0,3,"NAO_INFORMADO","CONDOMINIO_CASAS","Casas 385, 387 e 389",-26.211728,-52.684954],
  ["PRD-237",53,"Corteo residence","Rua José Fraron, 160",4,0,"EXTERNO","SEM_ACESSO","",-26.206977,-52.682858],
  ["PRD-241",48,"Edifício s/ nome","Rua Nereu Ramos, 1075",4,0,"EXTERNO","SEM_ACESSO,PEDE_NUM_APTO","",-26.217251,-52.673526],
  ["PRD-248",49,"Edifício s/ nome","Rua Manuel Ribas, 469",3,0,"EXTERNO","","Sobre a Refrigeração Escopel",-26.216145,-52.663343],
  ["PRD-146",71,"Edifício Compagnoni","Rua Iguaçu, 1265",2,0,"EXTERNO","SEM_ACESSO,EXIGE_CODIGO","",-26.227424,-52.664714],
  ["PRD-147",71,"Ed. Residencial Genova","Rua Tupinambá, 177",8,0,"EXTERNO","EXIGE_CODIGO","",-26.226764,-52.665915],
  ["PRD-148",72,"Prédio Amora Cosméticos","Rua Ibiporã, 1166",3,4,"EXTERNO","SEM_ACESSO","",-26.226225,-52.665852],
  ["PRD-149",72,"Prédio Ciber tech","Rua Ibiporã, 1180",3,4,"EXTERNO","PEDE_NUM_APTO","",-26.226242,-52.665701],
  ["PRD-150",3,"Prédio Farmacia Bela Vita","Rua Itabira, 1200",2,4,"SEM_INTERFONE","COM_ACESSO","",-26.224644,-52.673179],
  ["PRD-221",67,"Residencial Atlantes","Trav. Indus, 51",6,0,"EXTERNO","EXIGE_CODIGO","",-26.228904,-52.66604],
  ["PRD-247",71,"Edifício s/ nome","Rua Daniel Pagnoncelli, 334",3,6,"EXTERNO","EXIGE_CODIGO","",-26.226996,-52.6627],
  ["PRD-151",34,"Edifício s/ nome","Rua Iguaçu, 892",2,4,"EXTERNO","SEM_ACESSO","",-26.22696,-52.668874],
  ["PRD-152",34,"Lebron","Rua Iguaçu, 888",4,0,"EXTERNO","SEM_ACESSO","Edifício misto (comercial e residencial)",-26.226955,-52.668924],
  ["PRD-153",37,"Edifício Premium","Avenida Tupi, 2695",10,14,"EXTERNO","SEM_ACESSO","",-26.229507,-52.671594],
  ["PRD-154",36,"Ed. Clotilde Amadora","Rua Tocantins, 260",11,0,"EXTERNO","SEM_ACESSO,EXIGE_CODIGO,COM_CAMERA","",-26.228133,-52.670481],
  ["PRD-155",36,"Ed. Ottilio Amadori","Rua Tocantins, 2075",19,0,"EXTERNO","SEM_ACESSO,EXIGE_CODIGO","",-26.22802,-52.670465],
  ["PRD-197",36,"Residencial Parma","Rua Itapuã, 804",7,0,"EXTERNO","EXIGE_CODIGO","",-26.22902,-52.667396],
  ["PRD-202",36,"Ed. Aimoré","Rua Aimoré, 312",8,0,"EXTERNO","PEDE_NUM_APTO,COM_CAMERA","",-26.22847,-52.66838],
  ["PRD-220",36,"Prédio da Dimare","Rua Goianazes, 365",7,0,"EXTERNO","SEM_ACESSO,EXIGE_CODIGO","",-26.228587,-52.669468],
  ["PRD-224",36,"Sunset Yellow","Rua Goianazes, 510",6,23,"NAO_INFORMADO","","",-26.228855,-52.669506],
  ["PRD-234",36,"Residencial Bergamo","Rua Goianazes, 331",6,0,"EXTERNO","SEM_ACESSO,COM_CAMERA","",-26.228587,-52.669468],
  ["PRD-245",39,"Ed. Cancún","Rua Araribóia, 628",3,0,"EXTERNO","","",-26.228659,-52.674088],
  ["PRD-158",39,"Edifício s/ nome","Avenida Tupi, 55",3,4,"EXTERNO","SEM_ACESSO","Prédio da Paraná Plástico",-26.228937,-52.671616],
  ["PRD-159",39,"Edifício s/ nome","Avenida Tupi, 47",3,0,"NAO_INFORMADO","COM_ACESSO","Sobre a Magazine Avenida",-26.228937,-52.671616],
  ["PRD-160",39,"Edifício s/ nome","Avenida Tupi, 2574",2,0,"EXTERNO","SEM_ACESSO","",-26.228937,-52.671616],
  ["PRD-161",39,"Ed. Palacio dos Arcos","Rua Pedro Ramires de Mello, 47",4,12,"NAO_INFORMADO","COM_ACESSO","",-26.227911,-52.672528],
  ["PRD-162",39,"Ed. Cavazzole","Rua Pedro Ramires de Mello, 21",10,18,"EXTERNO","ACESSO_RESTRITO","",-26.227821,-52.672348],
  ["PRD-163",3,"Edifício s/ nome","Rua Guarani, 2574",2,0,"NAO_INFORMADO","","Ao lado do Hotel San Pietro",-26.22637,-52.672769],
  ["PRD-164",39,"Ed. Janaina Cent","Rua Caramuru",3,12,"EXTERNO","SEM_ACESSO","",-26.229887,-52.672711],
  ["PRD-165",39,"Edifício s/ nome","Rua Caramuru, 107",3,12,"EXTERNO","SEM_ACESSO","",-26.229563,-52.672666],
  ["PRD-167",39,"Hotel Luz","Rua Araribóia",3,74,"NAO_INFORMADO","","",-26.228753,-52.673181],
  ["PRD-168",39,"Condominío Ouro Negro","Rua Caramuru, 331",6,6,"EXTERNO","SEM_ACESSO","Esquina c/ Rua Pedro Ramires de Mello",-26.227965,-52.673021],
  ["PRD-169",63,"Condomínio Leonardo Frederico","Rua Pedro Ramires de Mello",2,10,"EXTERNO","SEM_ACESSO","",-26.228749,-52.674281],
  ["PRD-170",63,"Residencial Ágape II","Rua Pedro Ramires de Mello",11,44,"EXTERNO","SEM_ACESSO","",-26.228704,-52.674185],
  ["PRD-171",39,"Ed. Dom Pedro","Rua Caramuru",13,48,"EXTERNO","SEM_ACESSO","",-26.229887,-52.672711],
  ["PRD-172",39,"Condomínio Eugênio","Avenida Tupi, 2660",6,0,"EXTERNO","","",-26.229357,-52.67165],
  ["PRD-173",37,"Ed. Vivaldi","Avenida Tupi, 2692",14,0,"EXTERNO","INTERFONE_DIGITAL","",-26.229446,-52.671589],
  ["PRD-174",37,"Ed. Colibri","Rua Itacolomi, 830",8,0,"EXTERNO","SEM_ACESSO","",-26.230117,-52.671647],
  ["PRD-175",3,"Edifício s/ nome","Rua Guarani, 141",12,0,"NAO_INFORMADO","SEM_ACESSO","Próximo à Leve Confecções",-26.227245,-52.672251],
  ["PRD-176",39,"Resid. Verissimo Rizzi","Rua Pedro Ramires de Mello, 20",16,0,"EXTERNO","SEM_ACESSO,INTERFONE_DIGITAL","",-26.227818,-52.672341],
  ["PRD-177",3,"Edifício s/ nome","Rua Guarani, 27",3,6,"EXTERNO","","Ao lado da Paraná Plástico",-26.228139,-52.67174],
  ["PRD-178",63,"Ed. Centro Médico","Rua Pedro Ramires de Mello, 396",4,0,"SEM_INTERFONE","COM_ACESSO","",-26.229637,-52.676133],
  ["PRD-179",63,"Ed. Monte Ararate","Rua Paraná, 804",8,0,"EXTERNO","SEM_ACESSO,EXIGE_CODIGO,COM_CAMERA","",-26.228978,-52.676626],
  ["PRD-180",63,"Condominio Unicenter","Rua Pedro Ramires de Mello, 326",3,0,"SEM_INTERFONE","SEM_ACESSO","",-26.229187,-52.675208],
  ["PRD-181",39,"Edificio Tonetti","Rua Tamoio, 633",2,4,"EXTERNO","SEM_ACESSO","",-26.228589,-52.67413],
  ["PRD-182",39,"Resid. Monte Efraim","Rua Tamoio, 600",9,4,"NAO_INFORMADO","EM_REFORMA","",-26.228845,-52.673971],
  ["PRD-183",63,"Edifício s/ nome","Rua Pedro Ramires de Mello, 274",0,4,"EXTERNO","COM_ACESSO","Edifício misto (4 aptos residenciais)",-26.22886,-52.674517],
  ["PRD-184",63,"Edificio Lorenzo","Rua Pedro Ramires de Mello, 258",9,0,"EXTERNO","EXIGE_CODIGO","",-26.22876,-52.674304],
  ["PRD-185",63,"Edificio Hospital de Olhos","Rua Pedro Ramires de Mello, 256",3,0,"SEM_INTERFONE","COM_ACESSO","Edifício comercial (Hospital de Olhos)",-26.228748,-52.674278],
  ["PRD-186",39,"Edifício s/ nome","Rua Pedro Ramires de Mello, 76",3,12,"NAO_INFORMADO","SEM_ACESSO","Esquina c/ Papelaria Apolo",-26.227988,-52.672682],
  ["PRD-187",39,"Edifício s/ nome","Rua Pedro Ramires de Mello, 60",2,3,"SEM_INTERFONE","COM_ACESSO","Sobre a Papelaria Apolo",-26.227922,-52.672551],
  ["PRD-188",39,"Edifício s/ nome","Rua Araribóia, 774",3,0,"NAO_INFORMADO","SEM_ACESSO,EM_REFORMA","",-26.228659,-52.674088],
  ["PRD-189",39,"Cora Coralina","Rua Araribóia, 784",6,0,"EXTERNO","SEM_ACESSO","",-26.228659,-52.674088],
  ["PRD-199",67,"Ed. Adão de Oliveira","Rua Sergipe, 55",5,0,"EXTERNO","SEM_ACESSO,PEDE_NUM_APTO","",-26.230374,-52.664263],
  ["PRD-200",67,"Ed. Leonidas de Oliveira","Rua Sergipe, 23",4,0,"EXTERNO","SEM_ACESSO","",-26.230374,-52.664263],
  ["PRD-201",39,"Ed. Maria de Oliveira","Rua Araribóia, 1032",5,0,"EXTERNO","SEM_ACESSO","",-26.228659,-52.674088],
  ["PRD-198",14,"Condominio Vila Nova","Rua Itapuã, 605",4,0,"EXTERNO","","",-26.222616,-52.666459]
];
