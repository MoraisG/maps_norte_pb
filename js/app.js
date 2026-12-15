/**
 * Controlador Principal da Aplicação PWA — Gestão de Territórios Congregação Norte PB
 * Padrão Visual: Google Material Design 3 Minimalista
 * Regras de Negócio:
 * - Fila estrita dos 5 territórios mais antigos disponíveis (seleção de até 3 por vez com LockService anti-concorrência)
 * - Devolução em 2 etapas (Completo -> 120d | Não Completo -> Quadras faltantes, Prédios não trabalhados ou Não iniciado)
 * - Guia de Prédios integrado ao cartão com marcação macro de prédio trabalhado (LGPD Privacy by Design)
 */
const App = {
  usuarioAtual: null,
  territorios: [],
  usuariosAdmin: [],
  territoriosSelecionados: new Set(),
  modoLocal: false,                       // sem sessão: trabalha com os dados do aparelho e guarda as marcações na fila
  DIAS_MODO_LOCAL: 30,                    // validade do retrato para abrir em modo local (aparelho sem rede)
  JANELA_ABRIR_SEM_INTERNET_MIN: 60,      // spec 09 / Q3: "Abrir sem internet" só até 1 h depois da última confirmação do servidor
  ESPERA_BOTAO_GOOGLE_MS: 8000,           // sem o botão do Google neste tempo, oferece "Abrir sem internet"
  _origemModoLocal: "",                   // "retrato" (aparelho sem rede) | "forcado" (botão Abrir sem internet) | "sessao" (sessão venceu com o app aberto)
  _conexaoVoltou: false,                  // evento "online" recebido durante o modo local
  _confirmadoEm: 0,                       // última resposta válida do servidor (login ou sincronização), gravada no retrato
  _versaoListagem: "",                    // versão da última listagem aplicada (devolvida ao servidor em versaoConhecida)
  _pendentesPorChave: {},                 // escritas de progresso em andamento, por prédio/território
  _seriePorChave: {},
  _geometria: { versao: "", wkts: {} },   // polígonos por número de território, recebidos à parte da listagem
  _geracaoSessao: 0,                      // sobe a cada saída para o login: respostas antigas são descartadas
  _perguntouSemLogin: false,              // já perguntou nesta sessão sobre as marcações feitas sem login

  init() {
    this.registrarServiceWorker();
    this.configurarEventosUI();

    const token = ApiClient.obterTokenSessao();
    const usr = ApiClient.obterUsuarioSessao();
    if (token && usr) {
      this.usuarioAtual = usr;
      this.entrarModoAutenticado();
    } else {
      this.inicializarBotaoGoogle();
      this.tentarModoLocal();
    }

    window.addEventListener("sessao-expirada", () => this.aoExpirarSessao());

    // Spec 07 / Q9: o pacote de satélite foi removido; apaga o registro antigo, se existir
    Armazenamento.remover("pacotes").catch(() => {});

    // Conexão e fila de escritas pendentes
    FilaEscrita.definirOuvinte(() => this.atualizarFaixasConexao());
    window.addEventListener("online", () => this.aoVoltarConexao());
    window.addEventListener("offline", () => {
      this._conexaoVoltou = false;
      this.atualizarFaixasConexao();
    });
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && this.usuarioAtual && !this.modoLocal) this.enviarFilaPendente();
    });
    this.atualizarFaixasConexao();
  },

  /** true quando não dá para falar com o servidor agora (sem rede ou em modo somente local). */
  semConexao() {
    return Boolean(this.modoLocal) || navigator.onLine === false;
  },

  /**
   * Modo somente local: sem sessão (ex.: app reaberto em campo). Mostra só os cartões que estavam
   * com o último usuário deste aparelho, a partir do retrato salvo, e guarda as marcações na fila.
   * Nada é pedido ao servidor; para enviar as marcações, o login é exigido.
   *
   * - Sem opções: só com o aparelho sem rede (navigator.onLine === false) e retrato de até
   *   DIAS_MODO_LOCAL dias (caminho anterior à spec 09, sem mudança).
   * - { forcar: true }: botão "Abrir sem internet" (sinal fraco com o aparelho "online"). Só se o
   *   servidor confirmou o app na última hora (spec 09 / Q3; ver podeAbrirSemInternet).
   * Devolve true se entrou no modo local.
   */
  async tentarModoLocal(opcoes) {
    const forcar = Boolean(opcoes && opcoes.forcar);
    if (!forcar && navigator.onLine !== false) return false;
    try {
      const [retrato, geometria] = await Promise.all([Armazenamento.ler("retrato"), Armazenamento.ler("geometria")]);
      if (!retrato || !retrato.usuario || !Array.isArray(retrato.territorios)) return false;
      if (forcar) {
        if (!this.podeAbrirSemInternet(retrato)) return false;
      } else {
        const recente = Date.now() - Number(retrato.salvoEm || 0) < this.DIAS_MODO_LOCAL * 86400000;
        if (!recente) return false;
      }
      if (this.usuarioAtual) return false;                          // logou enquanto lia
      if (!forcar && navigator.onLine !== false) return false;     // a rede voltou enquanto lia

      const wkts = (geometria && geometria.wkts) || {};
      const meus = retrato.territorios
        .filter(t => t.emMinhaPosse)
        .map(t => Object.assign({}, t, { wkt: wkts[String(t.numero)] || "" }));
      if (!meus.length) return false;

      this.modoLocal = true;
      this._origemModoLocal = forcar ? "forcado" : "retrato";
      this._conexaoVoltou = false;
      this.usuarioAtual = retrato.usuario;
      this._geometria = { versao: String((geometria && geometria.versao) || ""), wkts };
      this._geometriaSalva = this._geometria.versao;
      this.entrarModoAutenticado();
      this.aplicarListaTerritoriosServidor(meus);
      this.alternarAba("tab-meus");
      this.atualizarFaixasConexao();
      return true;
    } catch (e) {
      // Sem retrato utilizável: permanece na tela de login
      return false;
    }
  },

  /**
   * Spec 09 / Q3: "Abrir sem internet" vale só se o servidor confirmou o app (login ou
   * sincronização) há no máximo JANELA_ABRIR_SEM_INTERNET_MIN minutos e há cartão com o usuário.
   * Data de confirmação no futuro (relógio adiantado/atrasado) não vale.
   */
  podeAbrirSemInternet(retrato, agora = Date.now()) {
    if (!retrato || !retrato.usuario || !Array.isArray(retrato.territorios)) return false;
    const desde = agora - Number(retrato.confirmadoEm || 0);
    if (!(desde >= 0 && desde <= this.JANELA_ABRIR_SEM_INTERNET_MIN * 60000)) return false;
    return retrato.territorios.some(t => t && t.emMinhaPosse);
  },

  /**
   * Sessão vencida ou recusada (401). Spec 09 / Q3: com o app aberto e os cartões na tela, NÃO
   * vai para o login: passa ao modo local com os dados que já estão na tela (sem limite de
   * tempo) e as marcações vão para a fila. A faixa "Entrar" leva ao login quando a pessoa quiser.
   */
  aoExpirarSessao() {
    if (this.modoLocal) return;   // já está sem sessão, trabalhando com os dados do aparelho
    if (this.usuarioAtual && this.territorios.length) {
      ApiClient.limparSessaoLocal();
      this.modoLocal = true;
      this._origemModoLocal = "sessao";
      this._conexaoVoltou = false;
      this.atualizarFaixasConexao();
      return;
    }
    this.sairParaTelaLogin("Sua sessão expirou. Por favor, entre novamente com sua conta Google.");
  },

  /**
   * A rede voltou. No modo local, só mostra a faixa "Conexão voltou — entrar" (não recarrega
   * nem interrompe a visita); fora dele, envia o que ficou na fila.
   */
  aoVoltarConexao() {
    if (this.modoLocal) {
      this._conexaoVoltou = true;
      this.atualizarFaixasConexao();
      return;
    }
    this.atualizarFaixasConexao();
    if (this.usuarioAtual) this.enviarFilaPendente().then(r => { if (r && r.enviados) this.sincronizarDados({ silencioso: true }); });
  },

  /**
   * Botão "Entrar" da faixa de reconexão: guarda o retrato e vai para o login. As marcações da
   * fila continuam no aparelho e sobem depois do login (sincronizarDados envia a fila antes).
   */
  async entrarDeNovo() {
    clearTimeout(this._temporizadorRetrato);
    try { await this.salvarRetratoLocal(); } catch (e) {}
    // A lista volta do retrato completo depois do login (no modo local a tela tinha só os seus cartões)
    this.territorios = [];
    // Sem o script do Google (não carregou sem rede), só recarregando aparece o botão de login
    if (!(window.google && window.google.accounts && window.google.accounts.id)) {
      location.reload();
      return;
    }
    if (typeof MapaTerritorios !== "undefined" && MapaTerritorios.fecharModalTerritorio) MapaTerritorios.fecharModalTerritorio();
    this.modoLocal = false;
    this._origemModoLocal = "";
    this._conexaoVoltou = false;
    this.sairParaTelaLogin("");
    this.atualizarFaixasConexao();
  },

  /** Texto da faixa de reconexão (modo local com o aparelho "online"), ou "" para escondê-la. */
  textoFaixaReconexao() {
    if (!this.modoLocal || navigator.onLine === false) return "";
    if (this._conexaoVoltou) return "Conexão voltou. Entre para enviar as marcações guardadas e atualizar os cartões.";
    if (this._origemModoLocal === "sessao") return "Sessão encerrada: os cartões continuam na tela e as marcações ficam guardadas até você entrar de novo.";
    if (this._origemModoLocal === "forcado") return "Aberto sem internet: as marcações ficam guardadas até você entrar com a internet funcionando.";
    return "";
  },

  /** Envia a fila do aparelho (se houver) e avisa o resultado. */
  async enviarFilaPendente(opcoes) {
    if (!this.usuarioAtual || this.modoLocal) return null;
    await this.confirmarMarcacoesSemLogin(Boolean(opcoes && opcoes.manual));
    if (!this.usuarioAtual || this.modoLocal) return null;
    const r = await FilaEscrita.descarregar(this.usuarioAtual.email);
    if (r.enviados) Utils.mostrarToast(`${r.enviados} alteração(ões) feita(s) sem conexão foram enviadas.`, "sucesso");
    else if (opcoes && opcoes.manual && r.restantes) Utils.mostrarToast("Ainda sem conexão com o servidor. As alterações continuam guardadas no aparelho.", "aviso");
    if (r.recusados) Utils.mostrarToast(`${r.recusados} alteração(ões) não foram aceitas pelo servidor. Toque em "Ver" para os detalhes.`, "erro");
    this.atualizarFaixasConexao();
    return r;
  },

  /**
   * Marcações feitas neste aparelho sem login (modo local) só sobem depois que a pessoa que
   * entrou confirma que foi ela. Pergunta uma vez por sessão (ou quando ela toca em "Enviar").
   * Não confirmou: as marcações ficam guardadas, e ela pode descartá-las.
   */
  async confirmarMarcacoesSemLogin(manual) {
    const usuario = this.usuarioAtual;
    if (!usuario || (this._perguntouSemLogin && !manual)) return;
    const itens = await FilaEscrita.listarSemLogin(usuario.email);
    if (!itens.length || this.usuarioAtual !== usuario) return;
    this._perguntouSemLogin = true;
    const nomes = { "predios/marcar-trabalhado": "Prédio trabalhado", "predios/marcar-apartamentos": "Apartamentos trabalhados", "quadras/salvar": "Quadras trabalhadas", "pontos/marcar-visitado": "Casa visitada" };
    const linhas = itens.map(i => {
      const territorio = i.payload && i.payload.numeroTerritorio ? ` — Território ${Number(i.payload.numeroTerritorio)}` : "";
      const quando = i.criadoEm ? Utils.escapeHtml(new Date(Number(i.criadoEm)).toLocaleString("pt-BR")) : "";
      return `<li><strong>${Utils.escapeHtml(nomes[i.rota] || i.rota)}${Utils.escapeHtml(territorio)}</strong>${quando ? `<br>${quando}` : ""}</li>`;
    }).join("");
    const enviar = await ModalM3.confirmar({
      titulo: "Marcações feitas sem login",
      mensagem: `Estas ${itens.length === 1 ? "marcação foi feita" : `${itens.length} marcações foram feitas`} neste aparelho com o app aberto sem login. Foi você? Elas só serão enviadas com a sua confirmação.`,
      detalhesHtml: `<ul class="lista-nao-enviados">${linhas}</ul>`,
      textoConfirmar: "Sim, enviar",
      textoCancelar: "Não fui eu",
      icone: "❓"
    });
    if (this.usuarioAtual !== usuario) return;
    if (enviar) {
      await FilaEscrita.confirmarSemLogin(usuario.email);
      return;
    }
    const descartar = await ModalM3.confirmar({
      titulo: "Descartar estas marcações?",
      mensagem: "Elas serão apagadas deste aparelho e não serão enviadas. Se preferir decidir depois, elas continuam guardadas e você pode enviá-las pelo botão \"Enviar\" da faixa de alterações.",
      textoConfirmar: "Descartar",
      textoCancelar: "Decidir depois",
      variante: "perigo",
      icone: "⚠️"
    });
    if (this.usuarioAtual !== usuario) return;
    if (descartar) await FilaEscrita.descartarSemLogin(usuario.email);
    this.atualizarFaixasConexao();
  },

  avisarGuardadoNoAparelho() {
    Utils.mostrarToast(this.modoLocal
      ? "Salvo no aparelho. Será enviado depois que você entrar de novo."
      : "Sem conexão: salvo no aparelho. Será enviado quando a internet voltar.", "aviso");
    this.atualizarFaixasConexao();
  },

  /** Atualiza as faixas "sem conexão" e "alterações aguardando envio". */
  async atualizarFaixasConexao() {
    const textoReconexao = this.textoFaixaReconexao();
    const faixaReconexao = document.getElementById("faixa-reconexao");
    if (faixaReconexao) {
      faixaReconexao.hidden = !textoReconexao;
      const texto = document.getElementById("faixa-reconexao-texto");
      if (texto) texto.textContent = textoReconexao;
    }
    const faixaOffline = document.getElementById("faixa-offline");
    if (faixaOffline) {
      // A faixa de reconexão já explica o modo local: evita duas faixas seguidas
      faixaOffline.hidden = !this.semConexao() || Boolean(textoReconexao);
      faixaOffline.textContent = this.modoLocal && this._origemModoLocal !== "sessao"
        ? "Sem conexão — mostrando só os seus cartões salvos neste aparelho. As marcações serão enviadas depois do login."
        : "Sem conexão — trabalhando com os dados salvos neste aparelho.";
    }
    const faixaFila = document.getElementById("faixa-fila");
    if (!faixaFila) return;
    const email = this.usuarioAtual ? this.usuarioAtual.email : "";
    const { pendentes, recusados, semLogin } = email ? await FilaEscrita.contar(email) : { pendentes: 0, recusados: 0, semLogin: 0 };
    faixaFila.hidden = !(pendentes || recusados);
    const partes = [];
    const paraEnviar = pendentes - (semLogin || 0);
    if (paraEnviar) partes.push(`${paraEnviar} ${paraEnviar === 1 ? "alteração aguardando" : "alterações aguardando"} envio`);
    if (semLogin) partes.push(`${semLogin} feita${semLogin === 1 ? "" : "s"} sem login, aguardando confirmação`);
    if (recusados) partes.push(`${recusados} não ${recusados === 1 ? "enviada" : "enviadas"}`);
    document.getElementById("faixa-fila-texto").textContent = partes.join(" · ");
    document.getElementById("btn-enviar-fila").hidden = !pendentes || this.semConexao();
    document.getElementById("btn-ver-recusados").hidden = !recusados;
  },

  /** Mostra as alterações que o servidor não aceitou (ex.: cartão já devolvido) e permite dispensá-las. */
  async mostrarNaoEnviados() {
    if (!this.usuarioAtual) return;
    const itens = await FilaEscrita.listarRecusados(this.usuarioAtual.email);
    if (!itens.length) return;
    const nomes = { "predios/marcar-trabalhado": "Prédio trabalhado", "predios/marcar-apartamentos": "Apartamentos trabalhados", "quadras/salvar": "Quadras trabalhadas", "pontos/marcar-visitado": "Casa visitada" };
    const linhas = itens.map(i => {
      const territorio = i.payload && i.payload.numeroTerritorio ? ` — Território ${Number(i.payload.numeroTerritorio)}` : "";
      return `<li><strong>${Utils.escapeHtml(nomes[i.rota] || i.rota)}${Utils.escapeHtml(territorio)}</strong><br>${Utils.escapeHtml(i.recusado.motivo)}</li>`;
    }).join("");
    const dispensar = await ModalM3.confirmar({
      titulo: "Alterações não enviadas",
      mensagem: "Estas marcações foram feitas sem conexão e o servidor não aceitou:",
      detalhesHtml: `<ul class="lista-nao-enviados">${linhas}</ul>`,
      textoConfirmar: "Dispensar",
      textoCancelar: "Fechar",
      icone: "⚠️"
    });
    if (dispensar) {
      await FilaEscrita.descartarRecusados(this.usuarioAtual.email);
      this._versaoListagem = "";
      this.sincronizarDados({ silencioso: true });
    }
  },

  registrarServiceWorker() {
    if (!("serviceWorker" in navigator)) return;

    // Havia um service worker no controle e outro assumiu: uma versão nova foi publicada com o
    // app aberto. Em vez de recarregar sozinho (poderia interromper uma marcação), oferece o botão.
    const haviaControlador = Boolean(navigator.serviceWorker.controller);
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (haviaControlador) this.mostrarAvisoNovaVersao();
    });

    navigator.serviceWorker
      .register("sw.js", { updateViaCache: "none" })
      .then(reg => {
        reg.update().catch(() => {});
        // App instalado costuma ficar aberto por dias: confere se há versão nova ao voltar para ele
        document.addEventListener("visibilitychange", () => {
          if (!document.hidden) reg.update().catch(() => {});
        });
      })
      .catch(() => {});
  },

  mostrarAvisoNovaVersao() {
    const aviso = document.getElementById("aviso-nova-versao");
    if (aviso) aviso.hidden = false;
  },

  configurarEventosUI() {
    // Botões com ação assíncrona: spinner e trava contra clique duplo enquanto a chamada não termina
    const ligarAcaoAssincrona = (el, acao) => {
      if (!el) return;
      el.addEventListener("click", () => {
        if (Utils.estaOcupado(el)) return;
        Utils.sinalizarOcupado(el, acao());
      });
    };
    ligarAcaoAssincrona(document.getElementById("btn-logout"), () => this.executarLogout());
    // Spec 09 / L5: abrir sem internet (tela de login) e voltar ao login a partir do modo local
    ligarAcaoAssincrona(document.getElementById("btn-abrir-sem-internet"), () => this.abrirSemInternet());
    ligarAcaoAssincrona(document.getElementById("btn-reconectar"), () => this.entrarDeNovo());
    ligarAcaoAssincrona(document.getElementById("btn-refresh"), () => this.sincronizarDados());

    document.querySelectorAll(".nav-tab").forEach(btn => {
      btn.addEventListener("click", () => this.alternarAba(btn.dataset.tab));
    });

    document.getElementById("filter-search")?.addEventListener("input", () => this.renderizarCardsTerritorios());
    document.getElementById("filter-status")?.addEventListener("change", () => {
      this.limparSelecaoLote();
      this.renderizarCardsTerritorios();
    });
    document.getElementById("filter-tipo")?.addEventListener("change", () => {
      this.limparSelecaoLote();
      this.renderizarCardsTerritorios();
    });

    // Botão Solicitar na aba Solicitar e barra flutuante de seleção em lote (até 3 de 5)
    const btnLimparSel = document.getElementById("btn-limpar-selecao");
    const btnSolicitarLote = document.getElementById("btn-solicitar-lote");
    const btnSolicitarAba = document.getElementById("btn-solicitar-aba");
    if (btnLimparSel) {
      btnLimparSel.addEventListener("click", () => this.limparSelecaoLote());
    }
    ligarAcaoAssincrona(btnSolicitarLote, () => this.acaoSolicitarLote());
    ligarAcaoAssincrona(btnSolicitarAba, () => this.acaoSolicitarLote());

    // Dashboard e Relatório S-13
    this.inicializarSeletorAnoServico();
    const inputDashSearch = document.getElementById("dash-search-ocupados");
    if (inputDashSearch) {
      inputDashSearch.addEventListener("input", () => this.renderizarDashboardOcupacao());
    }
    const btnGerarPdf = document.getElementById("btn-gerar-pdf-ano-servico");
    ligarAcaoAssincrona(btnGerarPdf, () => this.exportarRelatorioPdfAnoServico());

    // Modal do Mapa e Prédios do Cartão
    const btnCloseModal = document.getElementById("btn-close-modal-mapa");
    const btnFecharModal = document.getElementById("btn-fechar-modal-mapa");
    const modalMapa = document.getElementById("modal-mapa-territorio");

    if (btnCloseModal) {
      btnCloseModal.addEventListener("click", () => MapaTerritorios.fecharModalTerritorio());
    }
    if (btnFecharModal) {
      btnFecharModal.addEventListener("click", () => MapaTerritorios.fecharModalTerritorio());
    }
    if (modalMapa) {
      modalMapa.addEventListener("click", e => {
        if (e.target === modalMapa) MapaTerritorios.fecharModalTerritorio();
      });
    }
    document.addEventListener("keydown", e => {
      if (e.key !== "Escape") return;
      // O cartão de impressão abre por cima da modal: Esc fecha primeiro o que está na frente
      if (MapaTerritorios.cartaoMap) MapaTerritorios.fecharCartaoImpressao();
      else if (ModalPredios.estaAberta()) ModalPredios.fechar();
      else MapaTerritorios.fecharModalTerritorio();
    });

    // Link direto (#t=12 abre o cartão; #cartao/12 abre a versão para impressão), ex.: QR do cartão impresso
    window.addEventListener("hashchange", () => {
      if (this.usuarioAtual && this.territorios.length) this.processarLinkDireto();
    });

    // Fila de alterações feitas sem conexão
    ligarAcaoAssincrona(document.getElementById("btn-enviar-fila"), () => this.enviarFilaPendente({ manual: true }).then(r => {
      if (r && r.enviados) return this.sincronizarDados({ silencioso: true });
    }));
    document.getElementById("btn-ver-recusados")?.addEventListener("click", () => this.mostrarNaoEnviados());

    // Aviso de nova versão: recarrega para trocar os arquivos em uso pelos recém-publicados
    document.getElementById("btn-atualizar-versao")?.addEventListener("click", () => location.reload());

    // Painel Admin
    const formUsuario = document.getElementById("form-admin-usuario");
    formUsuario.addEventListener("submit", e => {
      e.preventDefault();
      const btnSalvar = e.submitter || formUsuario.querySelector('button[type="submit"]');
      if (Utils.estaOcupado(btnSalvar)) return;
      Utils.sinalizarOcupado(btnSalvar, this.salvarUsuarioWhitelist());
    });

    // Designar (fora da fila) e transferir território entre dirigentes
    for (const [idForm, acao] of [["form-admin-designar", () => this.designarTerritorioAdmin()], ["form-admin-transferir", () => this.transferirTerritorioAdmin()]]) {
      const form = document.getElementById(idForm);
      form?.addEventListener("submit", e => {
        e.preventDefault();
        const btn = e.submitter || form.querySelector('button[type="submit"]');
        if (Utils.estaOcupado(btn)) return;
        Utils.sinalizarOcupado(btn, acao());
      });
    }
    document.getElementById("designar-territorio")?.addEventListener("change", () => this.atualizarDicasDesignacao());
    document.getElementById("transferir-territorio")?.addEventListener("change", () => this.atualizarDicasDesignacao());

    ligarAcaoAssincrona(document.getElementById("btn-admin-lembretes"), () => this.dispararLembretesAdmin());
    ligarAcaoAssincrona(document.getElementById("btn-refresh-audit"), () => this.carregarDadosAdmin());
  },

  /**
   * Botão do Google. O script dele pode não carregar (sem rede, sinal fraco): tenta a cada 400 ms
   * até ESPERA_BOTAO_GOOGLE_MS e então oferece "Abrir sem internet" (ou a orientação); depois
   * disso, continua tentando com menos frequência por mais 2 minutos e para.
   */
  inicializarBotaoGoogle(tentativa = 0) {
    clearTimeout(this._temporizadorBotaoGoogle);
    const clientId = ApiClient.getClientId();
    const container = document.getElementById("google-btn-container");

    if (!clientId) {
      container.innerHTML = `
        <p class="text-xs text-[#b3261e] bg-[#fce8e6] border border-[#f6aea9] px-3.5 py-2.5 rounded-2xl">
          Serviço de autenticação indisponível no momento. Contate o administrador.
        </p>`;
      return;
    }

    if (!window.google || !window.google.accounts || !window.google.accounts.id) {
      const rapidas = Math.ceil(this.ESPERA_BOTAO_GOOGLE_MS / 400);
      if (tentativa === rapidas) this.aoDemorarBotaoGoogle();
      if (tentativa < rapidas + 60) {
        this._temporizadorBotaoGoogle = setTimeout(() => this.inicializarBotaoGoogle(tentativa + 1), tentativa < rapidas ? 400 : 2000);
      }
      return;
    }

    container.innerHTML = "";
    window.google.accounts.id.initialize({
      client_id: clientId,
      callback: response => this.processarCallbackGoogle(response),
      auto_select: false
    });

    window.google.accounts.id.renderButton(container, {
      theme: "outline",
      size: "large",
      shape: "pill",
      text: "signin_with",
      locale: "pt-BR",
      width: 280
    });
  },

  /**
   * O botão do Google não apareceu a tempo (provavelmente sem internet). Spec 09 / Q3: oferece
   * "Abrir sem internet" se o servidor confirmou o app na última hora; senão, explica o que fazer.
   */
  async aoDemorarBotaoGoogle() {
    if (this.usuarioAtual) return;
    let retrato = null;
    try { retrato = await Armazenamento.ler("retrato"); } catch (e) {}
    if (this.usuarioAtual) return;
    this.mostrarOpcaoSemInternet(this.podeAbrirSemInternet(retrato));
  },

  mostrarOpcaoSemInternet(podeAbrir) {
    const caixa = document.getElementById("login-sem-internet");
    if (!caixa) return;
    document.getElementById("login-sem-internet-msg").textContent = podeAbrir
      ? "O login do Google não respondeu. Você pode abrir os seus cartões salvos neste aparelho; as marcações serão enviadas depois do login."
      : "Sem conexão. Abra o app com internet antes de sair para o campo e mantenha-o aberto.";
    document.getElementById("btn-abrir-sem-internet").hidden = !podeAbrir;
    caixa.hidden = false;
  },

  /** Botão "Abrir sem internet": confere a janela de 1 h de novo (o tempo pode ter passado). */
  async abrirSemInternet() {
    const entrou = await this.tentarModoLocal({ forcar: true });
    if (!entrou && !this.usuarioAtual) this.mostrarOpcaoSemInternet(false);
  },

  async processarCallbackGoogle(response) {
    const alertBox = document.getElementById("login-alert");
    const loadingText = document.getElementById("login-loading");
    alertBox.classList.add("hidden");
    loadingText.classList.remove("hidden");
    // Esconde o botão do Google durante a validação para não disparar um segundo login
    const botaoGoogle = document.getElementById("google-btn-container");
    if (botaoGoogle) botaoGoogle.style.visibility = "hidden";

    try {
      const res = await ApiClient.request("auth/login", { idToken: response.credential }, false);
      ApiClient.salvarSessao(res.sessionToken, res.usuario, res.expiraEm);
      // Login aceito = confirmação do servidor (spec 09 / Q3); sai de um modo local que tenha ficado
      this.modoLocal = false;
      this._origemModoLocal = "";
      this._confirmadoEm = Date.now();
      this._confirmarNoRetrato = true;
      this.usuarioAtual = res.usuario;
      this.entrarModoAutenticado();
      this.atualizarFaixasConexao();
    } catch (err) {
      document.getElementById("login-alert-msg").textContent =
        err.message || "Seu usuário não possui autorização para utilizar este sistema.";
      alertBox.classList.remove("hidden");
    } finally {
      loadingText.classList.add("hidden");
      if (botaoGoogle) botaoGoogle.style.visibility = "";
    }
  },

  entrarModoAutenticado() {
    document.getElementById("view-login").classList.add("hidden");
    document.getElementById("view-app").classList.remove("hidden");

    document.getElementById("header-user-info").textContent =
      `${this.usuarioAtual.nome} (${this.usuarioAtual.email})`;

    const badgeRole = document.getElementById("badge-role");
    badgeRole.textContent = this.usuarioAtual.perfil;

    const btnAdmin = document.getElementById("nav-btn-admin");
    const selectStatus = document.getElementById("filter-status");
    const inputSearch = document.getElementById("filter-search");

    // Spec 02: a interface segue as permissões enviadas pelo servidor (que sempre revalida)
    const btnEmCampo = document.querySelector('[data-tab="tab-dashboard"]');
    if (btnEmCampo) btnEmCampo.classList.toggle("hidden", !this.pode("gestao.visualizar"));
    btnAdmin.classList.toggle("hidden", !this.pode("auditoria.territorios"));
    btnAdmin.textContent = this.pode("usuarios.gerenciar") ? "Admin" : "Gestão";
    document.querySelectorAll("[data-so-admin]").forEach(el => el.classList.toggle("hidden", !this.pode("usuarios.gerenciar")));
    document.querySelectorAll("[data-so-supervisor]").forEach(el => el.classList.toggle("hidden", this.pode("usuarios.gerenciar")));

    if (this.pode("gestao.visualizar")) {
      if (selectStatus) selectStatus.classList.remove("hidden");
      if (inputSearch) inputSearch.classList.remove("hidden");
      badgeRole.className = this.usuarioAtual.perfil === "ADMIN"
        ? "px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wider rounded-full bg-[#fef7e0] text-[#b06000] border border-[#f5d087]"
        : "px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wider rounded-full bg-[#e6f4ea] text-[#146c2e] border border-[#a8dab5]";
    } else {
      if (selectStatus) {
        selectStatus.value = "FILA_5";
        selectStatus.classList.add("hidden");
      }
      if (inputSearch) {
        inputSearch.value = "";
        inputSearch.classList.add("hidden");
      }
      badgeRole.className = "px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider rounded-full bg-[#d3e3fd] text-[#041e49]";
    }

    // Sempre começa numa aba que todo perfil pode ver (a aba aberta pela conta anterior, como o
    // painel Admin, não continua visível para quem entra depois)
    this.alternarAba("tab-territorios");

    if (!this.modoLocal) this.abrirComRetratoLocal();
  },

  /**
   * Abertura rápida: mostra na hora o retrato salvo no aparelho (se for desta conta) e só então
   * sincroniza com o servidor em segundo plano.
   */
  async abrirComRetratoLocal() {
    const usuario = this.usuarioAtual;
    try {
      // Outra conta neste aparelho: apaga os dados guardados e o que estava em memória
      if (await Armazenamento.definirDono(usuario.email)) {
        this.territorios = [];
        this._versaoListagem = "";
      }
      const [retrato, geometria] = await Promise.all([Armazenamento.ler("retrato"), Armazenamento.ler("geometria")]);
      // O usuário pode ter saído enquanto o banco local respondia
      if (this.usuarioAtual !== usuario) return;
      // Mantém a última confirmação do servidor já gravada (recarregar a página não a apaga)
      if (retrato && retrato.usuario && String(retrato.usuario.email || "").toLowerCase() === String(usuario.email || "").toLowerCase()) {
        this._confirmadoEm = Math.max(Number(this._confirmadoEm) || 0, Number(retrato.confirmadoEm) || 0);
      }
      if (geometria && geometria.wkts) {
        this._geometria = { versao: String(geometria.versao || ""), wkts: geometria.wkts };
        this._geometriaSalva = this._geometria.versao;
      }
      if (retrato && Array.isArray(retrato.territorios) && retrato.territorios.length && !this.territorios.length) {
        const lista = retrato.territorios.map(t => Object.assign({}, t, { wkt: this._geometria.wkts[String(t.numero)] || "" }));
        this.aplicarListaTerritoriosServidor(lista);
        this._versaoListagem = String(retrato.versao || "");
      }
      // Login recém-aceito: grava a confirmação já, mesmo que a sincronização a seguir falhe
      if (this._confirmarNoRetrato) {
        this._confirmarNoRetrato = false;
        await this.salvarRetratoLocal();
      }
    } catch (e) {
      // Sem retrato utilizável: segue para a sincronização normal
    }
    if (this.usuarioAtual !== usuario) return;
    this.atualizarFaixasConexao();
    // sincronizarDados envia antes o que ficou na fila do aparelho
    this.sincronizarDados({ silencioso: this.territorios.length > 0 });
  },

  /** Grava no aparelho a listagem atual (sem polígonos e sem e-mail de terceiros). */
  async salvarRetratoLocal() {
    const usuario = this.usuarioAtual;
    if (!usuario || !this.territorios.length) return;
    const limpar = t => {
      const copia = Object.assign({}, t);
      delete copia.wkt;
      delete copia.emailDirigente;
      return copia;
    };
    if (this.modoLocal) {
      // Em modo local a tela só tem os cartões do usuário: troca esses no retrato e mantém os demais
      const retrato = await Armazenamento.ler("retrato");
      if (!retrato || !Array.isArray(retrato.territorios)) return;
      const atuais = new Map(this.territorios.map(t => [Number(t.numero), limpar(t)]));
      retrato.territorios = retrato.territorios.map(t => atuais.get(Number(t.numero)) || t);
      await Armazenamento.gravar("retrato", retrato);
      return;
    }
    const territorios = this.territorios.map(limpar);
    await Armazenamento.gravar("retrato", {
      versao: this._versaoListagem,
      salvoEm: Date.now(),
      // Última resposta válida do servidor (login ou sincronização): janela de "Abrir sem internet"
      confirmadoEm: Number(this._confirmadoEm) || 0,
      usuario: { nome: usuario.nome, email: usuario.email, perfil: usuario.perfil },
      territorios
    });
    // Polígonos mudam raramente: só regrava quando a versão recebida do servidor muda
    if (this._geometriaSalva !== this._geometria.versao || !this._geometria.versao) {
      const wkts = {};
      for (const t of this.territorios) if (t.wkt) wkts[String(t.numero)] = t.wkt;
      await Armazenamento.gravar("geometria", { versao: this._geometria.versao, wkts });
      this._geometriaSalva = this._geometria.versao;
    }
  },

  /** Depois de uma marcação local, regrava o retrato sem travar a tela (junta mudanças próximas). */
  agendarSalvarRetrato() {
    clearTimeout(this._temporizadorRetrato);
    this._temporizadorRetrato = setTimeout(() => { this.salvarRetratoLocal().catch(() => {}); }, 400);
  },

  async executarLogout() {
    const email = this.usuarioAtual ? this.usuarioAtual.email : "";
    const { pendentes } = email ? await FilaEscrita.contar(email) : { pendentes: 0 };
    if (pendentes) {
      const sair = await ModalM3.confirmar({
        titulo: "Sair e perder alterações?",
        mensagem: `Há ${pendentes} alteração(ões) feita(s) sem conexão que ainda não foram enviadas. Ao sair, elas serão apagadas deste aparelho.`,
        textoConfirmar: "Sair mesmo assim",
        textoCancelar: "Continuar no app",
        variante: "perigo",
        icone: "⚠️"
      });
      if (!sair) return;
    }
    try {
      if (!this.semConexao()) await ApiClient.request("auth/logout", {});
    } catch (e) {}
    this.modoLocal = false;
    this._origemModoLocal = "";
    this._confirmadoEm = 0;
    // Logout explícito apaga tudo o que foi guardado neste aparelho
    clearTimeout(this._temporizadorRetrato);
    await Armazenamento.limparTudo();
    this.territorios = [];
    this._geometria = { versao: "", wkts: {} };
    this._geometriaSalva = undefined;
    this.sairParaTelaLogin();
  },

  sairParaTelaLogin(mensagemErro = "") {
    ApiClient.limparSessaoLocal();
    this._geracaoSessao++;
    this.usuarioAtual = null;
    this._versaoListagem = "";
    this._linkDiretoProcessado = false;
    this._perguntouSemLogin = false;
    this.usuariosAdmin = [];
    this.territoriosSelecionados.clear();
    this.atualizarBarraSelecaoFlutuante();
    this.limparTelasDaConta();
    document.getElementById("view-app").classList.add("hidden");
    document.getElementById("view-login").classList.remove("hidden");

    const semInternet = document.getElementById("login-sem-internet");
    if (semInternet) semInternet.hidden = true;
    if (mensagemErro) {
      document.getElementById("login-alert-msg").textContent = mensagemErro;
      document.getElementById("login-alert").classList.remove("hidden");
    } else {
      document.getElementById("login-alert").classList.add("hidden");
    }
    this.inicializarBotaoGoogle();
  },

  /**
   * Ao sair, nada do que a conta anterior viu fica na página (a próxima pessoa pode entrar na
   * mesma aba sem recarregar): esvazia listas e tabelas, inclusive a auditoria e os usuários do
   * painel Admin, e esconde todas as abas.
   */
  limparTelasDaConta() {
    const conteiners = [
      "grid-territorios", "grid-meus-territorios", "tbody-dash-ocupados", "tbody-meu-historico",
      "tbody-admin-usuarios", "lista-territorios-inativos", "lista-revisoes-predios",
      "lista-revisoes-predios-decididas", "tbody-admin-auditoria"
    ];
    for (const id of conteiners) {
      const el = document.getElementById(id);
      if (el) el.innerHTML = "";
    }
    document.querySelectorAll(".tab-panel").forEach(sec => sec.classList.add("hidden"));
    document.querySelectorAll(".nav-tab").forEach(btn => btn.classList.remove("active-tab"));
    if (typeof MapaTerritorios !== "undefined" && MapaTerritorios.fecharModalTerritorio) {
      try { MapaTerritorios.fecharModalTerritorio(); } catch (e) {}
    }
  },

  alternarAba(tabId) {
    document.querySelectorAll(".tab-panel").forEach(sec => sec.classList.add("hidden"));
    document.querySelectorAll(".nav-tab").forEach(btn => btn.classList.remove("active-tab"));

    const alvo = document.getElementById(tabId);
    if (alvo) alvo.classList.remove("hidden");

    const btnAtivo = document.querySelector(`.nav-tab[data-tab="${tabId}"]`);
    if (btnAtivo) btnAtivo.classList.add("active-tab");

    if (tabId !== "tab-territorios") {
      document.getElementById("floating-selection-bar")?.classList.add("hidden");
      document.getElementById("floating-selection-bar")?.classList.remove("flex");
    } else {
      this.atualizarBarraSelecaoFlutuante();
    }

    if (tabId === "tab-mapa") {
      MapaTerritorios.inicializar();
      MapaTerritorios.renderizarPoligonos(this.territorios);
    } else if (tabId === "tab-dashboard") {
      this.renderizarDashboardOcupacao();
    } else if (tabId === "tab-historico") {
      this.carregarMeuHistorico();
    } else if (tabId === "tab-admin" && this.pode("auditoria.territorios")) {
      this.carregarDadosAdmin();
    }
  },

  /** opcoes.silencioso: sincronização de fundo (não mostra aviso quando dá certo). */
  async sincronizarDados(opcoes) {
    // Uma sincronização de uma conta que já saiu não bloqueia a da conta atual
    if (this.sincronizando && this._geracaoSincronizando === this._geracaoSessao) return;
    const silencioso = Boolean(opcoes && opcoes.silencioso);
    // Sincronização de fundo não atropela marcações que ainda estão sendo enviadas
    if (silencioso && Object.keys(this._pendentesPorChave).length) return;
    if (this.modoLocal) return;
    // A resposta só vale para a conta que pediu: se alguém sair (e outra pessoa entrar) enquanto
    // ela está a caminho, é descartada em vez de aparecer e ser salva na conta seguinte
    const usuario = this.usuarioAtual;
    const geracao = this._geracaoSessao;
    const contaMudou = () => this._geracaoSessao !== geracao || this.usuarioAtual !== usuario || this.modoLocal;
    // Primeiro sobe o que foi marcado sem conexão; enquanto houver pendência, a lista do servidor
    // não é aplicada (apagaria da tela marcações que ainda não chegaram lá)
    const fila = await this.enviarFilaPendente();
    if (contaMudou()) return;
    if (fila && fila.restantes) {
      if (!silencioso) Utils.mostrarToast("Há alterações aguardando envio. A lista será atualizada depois que elas forem enviadas.", "aviso");
      return;
    }
    if (fila && fila.enviados) this._versaoListagem = "";
    this.sincronizando = true;
    this._geracaoSincronizando = geracao;
    try {
      // versaoConhecida: se nada mudou desde a última sincronização, o servidor responde só
      // "não modificado". geometriaSeparada: os polígonos (wkt) vêm à parte e só quando mudam.
      const res = await ApiClient.request("territorios/listar", {
        versaoConhecida: this._versaoListagem || "",
        geometriaSeparada: true,
        versaoGeometria: this._geometria.versao || ""
      });
      if (contaMudou()) return;
      // Configuração entregue só a usuários autenticados (ex.: chave de mapas da Esri)
      if (res.config) {
        MapaTerritorios.definirChaveEsri(res.config.chaveEsri);
      }

      // Resposta válida do servidor: renova a janela de "Abrir sem internet" (spec 09 / Q3)
      this._confirmadoEm = Date.now();
      if (res.naoModificado) {
        // Regrava o retrato mesmo sem mudança: renova salvoEm e confirmadoEm (spec 09 / L11)
        this.salvarRetratoLocal().catch(() => {});
        if (!silencioso) Utils.mostrarToast("Tudo atualizado: nenhuma mudança desde a última sincronização.", "sucesso");
        return;
      }

      if (res.geometria && res.geometria.wkts) {
        this._geometria = { versao: String(res.geometria.versao || ""), wkts: res.geometria.wkts };
      }
      // Recoloca o polígono em cada território (servidor antigo ou simulador já mandam wkt junto)
      const listaBruta = (res.territorios || []).map(t =>
        t.wkt === undefined ? Object.assign({}, t, { wkt: this._geometria.wkts[String(t.numero)] || "" }) : t
      );
      this.aplicarListaTerritoriosServidor(listaBruta);
      this._versaoListagem = String(res.versao || "");
      this.salvarRetratoLocal().catch(() => {});
      if (!silencioso) Utils.mostrarToast(" Fila e mapas sincronizados!", "sucesso");
    } catch (err) {
      if (contaMudou()) return;
      // Sessão vencida: a faixa de reconexão já avisa (spec 09 / L5)
      if (!(err && err.semSessao)) Utils.mostrarToast(err.message, "erro");
    } finally {
      if (this._geracaoSincronizando === geracao) this.sincronizando = false;
    }
  },

  aplicarListaTerritoriosServidor(listaBruta) {
    this.territorios = this.ordenarPorAntiguidade(this.normalizarTerritorios(listaBruta));

    // Remove da seleção qualquer território que não esteja mais disponível na fila de 5
    const fila5Set = new Set(this.obterFilaCincoDisponiveis().map(t => Number(t.numero)));
    for (const numSel of Array.from(this.territoriosSelecionados)) {
      if (!fila5Set.has(Number(numSel))) {
        this.territoriosSelecionados.delete(numSel);
      }
    }

    this.atualizarIndicadores();
    this.atualizarContagemRevisoes();
    this.renderizarInativosAdmin();
    this.renderizarCardsTerritorios();
    this.renderizarMeusTerritorios();
    this.renderizarDashboardOcupacao();
    this.atualizarBarraSelecaoFlutuante();

    if (MapaTerritorios.inicializado) {
      MapaTerritorios.renderizarPoligonos(this.territorios);
    }
    if (MapaTerritorios.territorioModalAtual) {
      MapaTerritorios.abrirModalTerritorio(MapaTerritorios.territorioModalAtual);
    }
    ModalPredios.atualizarSeAberto();

    // Link direto presente na URL: atendido uma vez, depois que os territórios chegam
    if (!this._linkDiretoProcessado) {
      this._linkDiretoProcessado = true;
      this.processarLinkDireto();
    }
  },

  /**
   * Abre o cartão indicado na URL: #t=12 (mapa do cartão) ou #cartao/12 (versão para impressão).
   * Só é chamado com o usuário autenticado; o número é validado contra a lista carregada.
   */
  processarLinkDireto() {
    const hash = String(location.hash || "");
    const cartao = /^#t=(\d{1,4})$/.exec(hash);
    const impressao = /^#cartao\/(\d{1,4})$/.exec(hash);
    const numero = Number((cartao || impressao || [])[1]);
    if (!numero) return;
    if (!this.territorios.some(t => Number(t.numero) === numero)) {
      Utils.mostrarToast(`Território ${numero} não encontrado.`, "aviso");
      return;
    }
    if (impressao) MapaTerritorios.abrirCartaoImpressao(numero);
    else MapaTerritorios.abrirModalTerritorio(numero);
  },

  normalizarTerritorios(lista) {
    return lista.map(t => {
      const copia = { ...t };
      if (!Array.isArray(copia.predios) || copia.predios.length === 0) {
        copia.predios = Utils.obterPrediosPadraoTerritorio(copia.numero);
      }
      if (!Array.isArray(copia.quadrasTrabalhadas)) copia.quadrasTrabalhadas = [];
      if (copia.statusReal === "INATIVO") {
        copia.diasDesdeDevolucao = 0;   // spec 03: inativo não volta a DISPONÍVEL/RECENTE no cliente
      } else if (copia.statusReal !== "OCUPADO") {
        const dias = Utils.calcularDiasDesdeData(copia.ultimaData);
        copia.diasDesdeDevolucao = dias;
        copia.statusReal = dias > Utils.DIAS_QUARENTENA_DEVOLUCAO ? "DISPONÍVEL" : "RECENTE";
      } else {
        copia.diasDesdeDevolucao = 0;
      }
      return copia;
    });
  },

  /**
   * Retorna estritamente os 5 territórios mais antigos atualmente disponíveis para solicitação (Regra da Fila Top 5)
   */
  obterFilaCincoDisponiveis(filtroTipoOpcional) {
    const filtroTipo = filtroTipoOpcional || (document.getElementById("filter-tipo")?.value || "TODOS");
    const disponiveisOrdenados = this.ordenarPorAntiguidade(
      this.territorios.filter(t => {
        if (t.statusReal !== "DISPONÍVEL") return false;
        const dias = Utils.calcularDiasDesdeData(t.ultimaData);
        if (dias <= Utils.DIAS_QUARENTENA_DEVOLUCAO) return false;
        if (filtroTipo === "COM_PREDIOS") {
          return Array.isArray(t.predios) && t.predios.length > 0;
        }
        if (filtroTipo !== "TODOS" && t.tipo !== filtroTipo) return false;
        return true;
      })
    );
    return disponiveisOrdenados.slice(0, Utils.LIMITE_FILA_EXIBICAO || 5);
  },

  filtrarFilaComPredios() {
    const sel = document.getElementById("filter-tipo");
    if (sel) {
      sel.value = "COM_PREDIOS";
      this.limparSelecaoLote();
      this.renderizarCardsTerritorios();
    }
  },

  /**
   * Spec 02: o servidor envia em usuario.permissoes o que o perfil pode fazer (só para a interface;
   * toda rota revalida). Sessão salva antes desta versão não tem a lista: ADMIN mantém tudo.
   */
  pode(acao) {
    const u = this.usuarioAtual;
    if (!u) return false;
    if (Array.isArray(u.permissoes)) return u.permissoes.indexOf(acao) >= 0;
    return u.perfil === "ADMIN";
  },

  /**
   * Verifica se o território pode ser solicitado:
   * - Deve estar DISPONÍVEL (> 120 dias)
   * - Deve constar nos 5 primeiros da fila de antiguidade
   */
  podeSolicitarTerritorio(t) {
    if (!t || t.statusReal === "OCUPADO") return false;
    const dias = Utils.calcularDiasDesdeData(t.ultimaData);
    if (dias <= Utils.DIAS_QUARENTENA_DEVOLUCAO || t.statusReal !== "DISPONÍVEL") return false;

    const fila5 = this.obterFilaCincoDisponiveis();
    return fila5.some(item => Number(item.numero) === Number(t.numero));
  },

  ordenarPorAntiguidade(lista) {
    return [...lista].sort((a, b) => {
      const aOcupado = a.statusReal === "OCUPADO" ? 1 : 0;
      const bOcupado = b.statusReal === "OCUPADO" ? 1 : 0;
      if (aOcupado !== bOcupado) return aOcupado - bOcupado;

      const tsA = Utils.obterTimestampData(a.ultimaData);
      const tsB = Utils.obterTimestampData(b.ultimaData);
      if (tsA !== tsB) return tsA - tsB;

      return Number(a.numero) - Number(b.numero);
    });
  },

  atualizarIndicadores() {
    const disp = this.territorios.filter(t => t.statusReal === "DISPONÍVEL").length;
    const ocup = this.territorios.filter(t => t.statusReal === "OCUPADO").length;
    const rec = this.territorios.filter(t => t.statusReal === "RECENTE").length;
    const meus = this.territorios.filter(t => t.emMinhaPosse).length;
    const fila5 = this.obterFilaCincoDisponiveis();

    document.getElementById("kpi-disponiveis").textContent = disp;
    document.getElementById("kpi-ocupados").textContent = ocup;
    document.getElementById("kpi-recentes").textContent = rec;
    document.getElementById("kpi-comigo").textContent = meus;
    document.getElementById("count-all").textContent = fila5.length;
    document.getElementById("count-mine").textContent = meus;
    const badgeOcupNav = document.getElementById("count-ocupados-nav");
    if (badgeOcupNav) badgeOcupNav.textContent = ocup;
  },

  alternarSelecaoTerritorio(numero) {
    const num = Number(numero);
    if (this.territoriosSelecionados.has(num)) {
      this.territoriosSelecionados.delete(num);
    } else {
      if (this.territoriosSelecionados.size >= Utils.LIMITE_SELECAO_LOTE) {
        Utils.mostrarToast(`Você pode selecionar no máximo ${Utils.LIMITE_SELECAO_LOTE} territórios dos ${Utils.LIMITE_FILA_EXIBICAO} disponíveis na fila.`, "aviso");
        return;
      }
      this.territoriosSelecionados.add(num);
    }
    this.renderizarCardsTerritorios();
    this.atualizarBarraSelecaoFlutuante();
  },

  limparSelecaoLote() {
    this.territoriosSelecionados.clear();
    this.renderizarCardsTerritorios();
    this.atualizarBarraSelecaoFlutuante();
  },

  atualizarBarraSelecaoFlutuante() {
    const qtd = this.territoriosSelecionados.size;
    const badgeTop = document.getElementById("queue-selection-badge");
    if (badgeTop) {
      badgeTop.textContent = `${qtd} de ${Utils.LIMITE_SELECAO_LOTE} selecionados`;
      badgeTop.className = qtd > 0
        ? "px-2.5 py-1 rounded-full text-[11px] font-bold bg-[#0b57d0] text-white"
        : "px-2.5 py-1 rounded-full text-[11px] font-semibold bg-slate-100 text-slate-700";
    }

    const btnSolicitarAba = document.getElementById("btn-solicitar-aba");
    const labelSolicitarAba = document.getElementById("btn-solicitar-aba-label");
    if (btnSolicitarAba) {
      btnSolicitarAba.disabled = qtd === 0;
    }
    if (labelSolicitarAba) {
      const nums = Array.from(this.territoriosSelecionados).sort((a, b) => a - b);
      labelSolicitarAba.textContent = qtd > 0
        ? `📌 Solicitar Selecionados (${qtd}/${Utils.LIMITE_SELECAO_LOTE}): ${nums.map(n => `T-${n}`).join(", ")}`
        : `📌 Solicitar Selecionados (0/${Utils.LIMITE_SELECAO_LOTE})`;
    }

    const bar = document.getElementById("floating-selection-bar");
    if (!bar) return;

    const abaTerritoriosAtiva = !document.getElementById("tab-territorios")?.classList.contains("hidden");
    if (qtd === 0 || !abaTerritoriosAtiva) {
      bar.classList.add("hidden");
      bar.classList.remove("flex");
      return;
    }

    const nums = Array.from(this.territoriosSelecionados).sort((a, b) => a - b);
    document.getElementById("floating-selection-count").textContent = String(qtd);
    document.getElementById("floating-selection-label").textContent =
      `${qtd} de ${Utils.LIMITE_SELECAO_LOTE} território(s): ${nums.map(n => `T-${n}`).join(", ")}`;
    document.getElementById("floating-selection-sub").textContent =
      `Clique em "Solicitar Selecionados" para confirmar`;

    bar.classList.remove("hidden");
    bar.classList.add("flex");
  },

  renderizarCardsTerritorios() {
    const filtroTipo = document.getElementById("filter-tipo")?.value || "TODOS";

    // Regra de negócio estrita: exibe sempre apenas os 5 territórios mais antigos disponíveis na fila
    const fila5 = this.obterFilaCincoDisponiveis(filtroTipo);
    const fila5MapPosicao = new Map();
    fila5.forEach((t, idx) => fila5MapPosicao.set(Number(t.numero), idx + 1));

    const listaExibicao = fila5;

    const container = document.getElementById("grid-territorios");
    if (!listaExibicao.length) {
      container.innerHTML = `
        <div class="col-span-full bg-white border border-slate-200 rounded-2xl text-center py-10 px-4 text-slate-500 text-xs">
          Nenhum território disponível na fila para o filtro selecionado no momento.
        </div>`;
      return;
    }

    container.innerHTML = listaExibicao.map(t =>
      this.criarHtmlCardTerritorio(t, fila5MapPosicao.get(Number(t.numero)) || null)
    ).join("");
  },

  renderizarMeusTerritorios() {
    const meus = this.territorios.filter(t => t.emMinhaPosse);
    const container = document.getElementById("grid-meus-territorios");

    if (!meus.length) {
      container.innerHTML = `
        <div class="col-span-full bg-white border border-slate-200 rounded-2xl p-8 text-center">
          <p class="text-sm font-bold text-slate-800">Você não possui cartões de território em sua posse no momento.</p>
          <p class="text-xs text-slate-500 mt-1">Acesse a aba "Solicitar", selecione até 3 dos 5 territórios da fila e clique em "Solicitar Selecionados".</p>
        </div>`;
      return;
    }

    container.innerHTML = meus.map(t => this.criarHtmlCardTerritorio(t, null)).join("");
  },

  criarHtmlCardTerritorio(t, posicaoFila = null) {
    const num = Number(t.numero);
    const naFila5 = Boolean(posicaoFila);
    const selecionado = this.territoriosSelecionados.has(num);
    const { badgeClass, label: statusLabel } = Utils.obterEstiloStatus(t, naFila5);
    const predios = Array.isArray(t.predios) ? t.predios : [];
    const qtdPredios = predios.length;
    const prediosConcluidos = predios.filter(p => p.trabalhadoNesteCiclo || p.ultimaDataConclusao).length;

    const infoPosse = t.statusReal === "OCUPADO"
      ? `<p class="text-xs text-[#b06000] font-medium mt-2">👤 Com: <strong>${Utils.escapeHtml(t.dirigente || "Dirigente")}</strong> desde ${Utils.formatarDataBr(t.ultimaData)}</p>`
      : `<p class="text-xs text-slate-500 mt-2">📅 Última conclusão: <strong>${Utils.formatarDataBr(t.ultimaData)}</strong></p>`;

    let infoPredios = "";
    if (qtdPredios > 0) {
      const amostra = predios.slice(0, 3);
      const itensHtml = amostra.map((p, idx) => {
        const { interfoneBadge } = Utils.obterBadgesPredio(p);
        const concluido = Boolean(p.trabalhadoNesteCiclo || p.ultimaDataConclusao);
        const qtdAptos = Array.isArray(p.aptosTrabalhados) ? p.aptosTrabalhados.length : 0;
        return `
          <div class="flex items-start justify-between gap-2 py-1.5 ${idx > 0 ? "border-t border-slate-200/70" : ""}">
            <div class="min-w-0">
              <p class="text-[11px] font-bold text-slate-800 truncate">${concluido ? "✓ " : ""}${idx + 1}. ${Utils.escapeHtml(p.nomeEdificio)}</p>
              <p class="text-[10px] text-slate-600 truncate">${Utils.escapeHtml(p.endereco)}${qtdAptos ? ` • 🚪 ${qtdAptos} apto(s) já trabalhado(s)` : ""}</p>
            </div>
            <span class="px-1.5 py-0.5 text-[9px] font-semibold rounded-full shrink-0 ${interfoneBadge.cls}">${interfoneBadge.texto}</span>
          </div>
        `;
      }).join("");

      const maisPrediosHtml = qtdPredios > 3
        ? `<button type="button" data-acao="abrir-predios" data-num="${num}" class="mt-1 w-full text-left text-[11px] font-bold text-[#0b57d0] hover:underline">
            + ${qtdPredios - 3} outro(s) prédio(s) no cartão — Ver todos →
          </button>`
        : "";

      infoPredios = `
        <div class="mt-3 p-2.5 rounded-xl bg-slate-50 border border-slate-200/90">
          <div class="flex items-center justify-between gap-2 mb-1">
            <span class="text-[11px] font-bold text-slate-800">🏢 ${qtdPredios} Prédio(s) no Cartão</span>
            <button type="button" data-acao="abrir-predios" data-num="${num}" class="text-[11px] font-bold text-[#0b57d0] hover:underline">
              ${t.statusReal === "OCUPADO" ? `${prediosConcluidos}/${qtdPredios} trabalhados →` : "Prédios e interfones →"}
            </button>
          </div>
          <div class="divide-y divide-slate-100">
            ${itensHtml}
          </div>
          ${maisPrediosHtml}
        </div>`;
    } else {
      infoPredios = `
        <div class="mt-3 px-3 py-2 rounded-xl bg-slate-50/70 border border-slate-200/60 flex items-center justify-between gap-2">
          <span class="text-[11px] text-slate-500">🏡 Sem prédios verticais neste cartão</span>
          ${naFila5 ? `<button type="button" data-acao="filtrar-fila-predios" class="text-[11px] font-semibold text-[#0b57d0] hover:underline shrink-0">Ver fila com prédios →</button>` : ""}
        </div>`;
    }

    // Progresso em campo: quadras marcadas com alfinete no mapa (apagadas na devolução)
    let infoQuadras = "";
    if (t.wkt && MapaTerritorios.podeEditarQuadras(t)) {
      const qtdQuadras = Array.isArray(t.quadrasTrabalhadas) ? t.quadrasTrabalhadas.length : 0;
      infoQuadras = `
        <div class="mt-2 px-3 py-2 rounded-xl bg-[#f4f8ff] border border-[#d3e3fd] flex items-center justify-between gap-2">
          <span class="text-[11px] text-slate-700">📍 ${qtdQuadras ? `<strong>${qtdQuadras}</strong> quadra(s) trabalhada(s)` : "Nenhuma quadra marcada"}</span>
          <button type="button" data-acao="marcar-quadras" data-num="${num}" class="text-[11px] font-bold text-[#0b57d0] hover:underline shrink-0">
            ${qtdQuadras ? "Editar no mapa →" : "Marcar no mapa →"}
          </button>
        </div>`;
    }

    let areaAcoes = "";
    if (this.podeSolicitarTerritorio(t)) {
      areaAcoes = `
        <button type="button" data-acao="alternar-selecao" data-num="${num}"
          class="flex-1 py-2 px-3.5 rounded-full text-xs font-semibold transition flex items-center justify-center gap-1.5 ${
            selecionado
              ? "bg-[#0b57d0] text-white shadow-xs"
              : "bg-[#d3e3fd] hover:bg-[#c2d7fc] text-[#041e49]"
          }">
          <span>${selecionado ? "✓ Selecionado" : "☐ Selecionar"}</span>
        </button>
      `;
    } else if (t.statusReal === "OCUPADO" && (t.emMinhaPosse || this.pode("territorios.devolverAlheio"))) {
      areaAcoes = `
        <button type="button" data-acao="devolver" data-num="${num}" class="flex-1 m3-btn-filled text-xs">
          Devolver Território
        </button>`;
    } else if (t.statusReal === "RECENTE") {
      areaAcoes = `
        <button disabled class="flex-1 py-2 px-3 rounded-full bg-slate-100 text-slate-400 font-semibold text-xs cursor-not-allowed">
          Em descanso (&le; 120 dias)
        </button>`;
    } else {
      areaAcoes = `
        <button disabled class="flex-1 py-2 px-3 rounded-full bg-slate-100 text-slate-400 font-semibold text-xs cursor-not-allowed">
          ${t.statusReal === "OCUPADO" ? "Em Campo" : "Aguardando Fila"}
        </button>`;
    }

    const btnMapa = t.wkt
      ? `<button type="button" data-acao="abrir-mapa" data-num="${num}" class="py-2 px-3.5 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold transition" title="Abrir o mapa do cartão">
          🗺️ Mapa
        </button>`
      : "";
    // Modal dedicada para marcar apartamentos e prédios trabalhados
    const btnPredios = qtdPredios
      ? `<button type="button" data-acao="abrir-predios" data-num="${num}" class="py-2 px-3.5 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold transition" title="Prédios e apartamentos deste cartão">
          🏢 Prédios (${qtdPredios})
        </button>`
      : "";

    const badgeFila = posicaoFila
      ? `<span class="px-2 py-0.5 text-[10px] font-bold rounded-full bg-[#d3e3fd] text-[#041e49]">#${posicaoFila} da Fila</span>`
      : "";

    return `
      <article class="m3-card p-4 flex flex-col justify-between ${selecionado || t.emMinhaPosse ? "selected-card" : ""}">
        <div>
          <div class="flex items-start justify-between gap-2">
            <div>
              <div class="flex items-center gap-1.5 flex-wrap">
                <span class="text-[11px] font-semibold text-slate-500 uppercase tracking-wider">${Utils.escapeHtml(t.tipo)}</span>
                ${badgeFila}
              </div>
              <h4 class="text-base font-bold text-slate-900 leading-snug mt-0.5">Território ${num} — ${Utils.escapeHtml(t.bairro)}</h4>
            </div>
            <span class="px-2.5 py-0.5 text-[10px] font-bold rounded-full border shrink-0 ${badgeClass}">
              ${Utils.escapeHtml(statusLabel)}
            </span>
          </div>
          ${infoPosse}
          ${infoPredios}
          ${infoQuadras}
        </div>
        <div class="mt-4 pt-3 border-t border-slate-100 flex items-center gap-2">
          ${areaAcoes}
          ${btnPredios}
          ${btnMapa}
        </div>
      </article>
    `;
  },

  /**
   * Solicitação individual ou em lote (até 3 territórios da fila de 5) com Modal Material 3 e tratamento de concorrência 409
   */
  async acaoSolicitar(numero) {
    await this.executarFluxoSolicitacao([Number(numero)]);
  },

  async acaoSolicitarLote() {
    const numeros = Array.from(this.territoriosSelecionados).sort((a, b) => a - b);
    if (!numeros.length) return;
    await this.executarFluxoSolicitacao(numeros);
  },

  async executarFluxoSolicitacao(numeros) {
    if (!numeros.length) return;
    if (this.avisarSePrecisaDeConexao("Solicitar território")) return;
    if (numeros.length > Utils.LIMITE_SELECAO_LOTE) {
      await ModalM3.alerta({
        icone: "⚠️",
        titulo: "Limite de seleção atingido",
        mensagem: `Você pode solicitar no máximo ${Utils.LIMITE_SELECAO_LOTE} territórios por vez dentre os ${Utils.LIMITE_FILA_EXIBICAO} disponíveis na fila.`
      });
      return;
    }

    const objetos = numeros.map(n => this.territorios.find(item => Number(item.numero) === Number(n))).filter(Boolean);
    for (const t of objetos) {
      if (!this.podeSolicitarTerritorio(t)) {
        await ModalM3.alerta({
          icone: "⏳",
          titulo: "Território fora da fila de solicitação",
          mensagem: `O Território ${t.numero} (${t.bairro}) não está disponível nos 5 primeiros da fila no momento.`
        });
        return;
      }
    }

    const listaHtml = `
      <div class="space-y-1.5">
        ${objetos.map(t => `
          <div class="px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 flex items-center justify-between text-xs">
            <span class="font-bold text-slate-900">Território ${Number(t.numero)} — ${Utils.escapeHtml(t.bairro)}</span>
            <span class="text-slate-500">${Array.isArray(t.predios) && t.predios.length ? `🏢 ${t.predios.length} prédio(s)` : Utils.escapeHtml(t.tipo)}</span>
          </div>
        `).join("")}
      </div>`;

    const confirmado = await ModalM3.confirmar({
      icone: "📌",
      titulo: objetos.length === 1
        ? `Solicitar Território ${objetos[0].numero}?`
        : `Solicitar ${objetos.length} Territórios da Fila?`,
      mensagem: objetos.length === 1
        ? `O cartão ficará registrado sob sua responsabilidade imediatamente.`
        : `Os ${objetos.length} cartões selecionados serão reservados simultaneamente para você.`,
      detalhesHtml: listaHtml,
      textoConfirmar: objetos.length === 1 ? "Confirmar Solicitação" : `Solicitar ${objetos.length} Territórios`,
      textoCancelar: "Cancelar"
    });

    if (!confirmado) return;

    try {
      Utils.mostrarToast("Verificando disponibilidade e registrando reserva...", "aviso");
      const res = await ApiClient.request("territorios/solicitar", { numerosTerritorios: numeros });
      this.territoriosSelecionados.clear();
      this.atualizarBarraSelecaoFlutuante();
      Utils.mostrarToast(res.mensagem, "sucesso");
      await this.sincronizarDados();
    } catch (err) {
      // Tratamento de Concorrência (HTTP 409): outro usuário retirou algum dos territórios da fila de 5
      if (err.codigo === 409) {
        if (Array.isArray(err.territorios)) {
          // Lista vinda de uma recusa (conflito de fila): a versão guardada deixa de valer
          this._versaoListagem = "";
          this.aplicarListaTerritoriosServidor(err.territorios);
        } else {
          await this.sincronizarDados();
        }
        await ModalM3.alerta({
          icone: "⚡",
          titulo: "Território retirado por outro dirigente",
          mensagem: err.message || "Um ou mais territórios selecionados acabaram de ser solicitados por outro usuário. A fila de 5 territórios foi atualizada automaticamente.",
          textoBotao: "Ver Fila Atualizada"
        });
        return;
      }
      Utils.mostrarToast(err.message, "erro");
    }
  },

  /**
   * Regra de Devolução em Duas Etapas (Modal M3):
   * 1. "Confirma que o território foi totalmente completo?"
   *    - SIM -> Concluído (quarentena 120 dias)
   *    - NÃO -> Modal com 3 opções:
   *      * Quadras faltantes -> Concluído (quarentena 120 dias)
   *      * Prédios não trabalhados -> Concluído (quarentena 120 dias)
   *      * Não iniciado -> Volta para a fila como DISPONÍVEL sem data de início e sem data de conclusão
   */
  /** Solicitar e devolver dependem da fila no servidor: sem conexão, só avisa. */
  avisarSePrecisaDeConexao(acao) {
    if (!this.semConexao()) return false;
    Utils.mostrarToast(`${acao} precisa de conexão com a internet. As marcações de progresso continuam funcionando.`, "aviso");
    return true;
  },

  /** Spec 03: lista de inativos no painel ADMIN (o publicador nem recebe inativos do servidor). */
  renderizarInativosAdmin() {
    const el = document.getElementById("lista-territorios-inativos");
    if (!el) return;
    const inativos = this.territorios.filter(t => t.statusReal === "INATIVO").sort((a, b) => Number(a.numero) - Number(b.numero));
    const cont = document.getElementById("count-territorios-inativos");
    if (cont) cont.textContent = inativos.length;
    el.innerHTML = inativos.length ? inativos.map(t => `
      <div class="p-3 flex flex-wrap items-center justify-between gap-2">
        <div class="min-w-0">
          <p class="text-xs font-semibold text-slate-800">Território ${Number(t.numero)} — ${Utils.escapeHtml(t.bairro)}</p>
          <p class="text-[11px] text-slate-500">${t.inativacao ? Utils.escapeHtml(Utils.rotuloMotivoInativacao(t.inativacao.motivo)) + (t.inativacao.em ? " · desde " + Utils.formatarDataBr(t.inativacao.em) : "") + (t.inativacao.observacao ? " · " + Utils.escapeHtml(t.inativacao.observacao) : "") : ""}</p>
        </div>
        <button data-acao="reativar-territorio" data-num="${Number(t.numero)}" class="px-3 py-1 rounded-full bg-[#d3e3fd] hover:bg-[#c2d7fc] text-[#041e49] text-[11px] font-semibold transition">Reativar</button>
      </div>`).join("") : `<p class="p-3 text-[11px] text-slate-500">Nenhum território inativo.</p>`;
  },

  /**
   * Gera o link público (somente leitura) do cartão e entrega pelo menu de compartilhar do
   * aparelho; sem ele, copia para a área de transferência.
   */
  async acaoCompartilharCartao(numero) {
    const num = Number(numero);
    let resposta;
    try {
      resposta = await ApiClient.request("territorios/compartilhar", { numeroTerritorio: num });
    } catch (e) {
      Utils.mostrarToast(e.message || "Não foi possível gerar o link.", "erro");
      return;
    }
    const base = new URL("cartao.html", location.href);
    const link = `${base.origin}${base.pathname}#c=${resposta.token}`;
    const validade = new Date(resposta.expiraEm).toLocaleDateString("pt-BR");
    const t = this.territorios.find(x => Number(x.numero) === num);
    const titulo = `Território ${num}${t && t.bairro ? " — " + t.bairro : ""}`;

    if (navigator.share) {
      try {
        await navigator.share({ title: titulo, text: `Cartão do ${titulo} (válido até ${validade})`, url: link });
        return;
      } catch (e) {
        if (e && e.name === "AbortError") return;   // a pessoa fechou o menu de compartilhar
      }
    }
    try {
      await navigator.clipboard.writeText(link);
      Utils.mostrarToast(`Link copiado! Válido até ${validade}.`);
    } catch (e) {
      window.prompt(`Copie o link do cartão (válido até ${validade}):`, link);
    }
  },

  async acaoInativarTerritorio(numero) {
    const t = this.territorios.find(x => Number(x.numero) === Number(numero));
    if (!t) return;
    const opcoes = Object.keys(Utils.MOTIVOS_INATIVACAO).map(k => `<option value="${k}">${Utils.escapeHtml(Utils.MOTIVOS_INATIVACAO[k])}</option>`).join("");
    const ok = await ModalM3.confirmar({
      icone: "🚫",
      titulo: `Inativar o Território ${Number(t.numero)}?`,
      subtituloHtml: `
        <p><strong>${Utils.escapeHtml(t.bairro)}</strong> sai da fila, das contagens e da lista dos publicadores. O histórico é mantido e dá para reativar depois.</p>
        <label for="inativar-motivo" class="block text-[11px] font-medium text-slate-600 mt-3 mb-1">Motivo</label>
        <select id="inativar-motivo" class="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-300 rounded-xl text-slate-900">${opcoes}</select>
        <label for="inativar-obs" class="block text-[11px] font-medium text-slate-600 mt-2 mb-1">Observação (obrigatória em "Outro")</label>
        <input id="inativar-obs" type="text" maxlength="300" class="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-300 rounded-xl text-slate-900" />`,
      textoConfirmar: "Inativar",
      textoCancelar: "Cancelar",
      variante: "perigo"
    });
    if (!ok) return;
    const dados = {
      numeroTerritorio: Number(t.numero),
      motivo: document.getElementById("inativar-motivo")?.value || "",
      observacao: (document.getElementById("inativar-obs")?.value || "").trim()
    };
    try {
      let res;
      try {
        res = await ApiClient.request("admin/territorios/inativar", dados);
      } catch (err) {
        if (!(err.codigo === 409 && err.dados && err.dados.confirmacaoNecessaria)) throw err;
        const confirmar = await ModalM3.confirmar({
          icone: "⚠️",
          titulo: "Cartão em campo",
          mensagem: err.message,
          textoConfirmar: "Devolver e inativar",
          textoCancelar: "Cancelar",
          variante: "perigo"
        });
        if (!confirmar) return;
        res = await ApiClient.request("admin/territorios/inativar", Object.assign({ devolverSeOcupado: true }, dados));
      }
      Utils.mostrarToast(res.mensagem, "sucesso");
      this._versaoListagem = "";
      await this.sincronizarDados({ silencioso: true });
    } catch (err) {
      Utils.mostrarToast(err.message, "erro");
    }
  },

  async acaoReativarTerritorio(numero) {
    const t = this.territorios.find(x => Number(x.numero) === Number(numero));
    if (!t) return;
    const ok = await ModalM3.confirmar({
      icone: "♻️",
      titulo: `Reativar o Território ${Number(t.numero)}?`,
      mensagem: `${t.bairro} volta para a fila conforme a data da última devolução.`,
      textoConfirmar: "Reativar",
      textoCancelar: "Cancelar"
    });
    if (!ok) return;
    try {
      const res = await ApiClient.request("admin/territorios/reativar", { numeroTerritorio: Number(t.numero) });
      Utils.mostrarToast(res.mensagem, "sucesso");
      this._versaoListagem = "";
      await this.sincronizarDados({ silencioso: true });
    } catch (err) {
      Utils.mostrarToast(err.message, "erro");
    }
  },

  async acaoDevolver(numero) {
    const t = this.territorios.find(item => Number(item.numero) === Number(numero));
    if (!t) return;
    if (this.avisarSePrecisaDeConexao("Devolver território")) return;

    const decisao = await ModalM3.abrirDevolucaoDuasEtapas(t);
    if (!decisao) return;

    try {
      Utils.mostrarToast(`Registrando devolução do Território ${numero}...`, "aviso");
      const res = await ApiClient.request("territorios/devolver", {
        numeroTerritorio: Number(numero),
        foiCompleto: decisao.foiCompleto,
        motivoNaoCompleto: decisao.motivoNaoCompleto
      });
      Utils.mostrarToast(res.mensagem, "sucesso");
      await this.sincronizarDados();
    } catch (err) {
      Utils.mostrarToast(err.message, "erro");
    }
  },

  /**
   * Marca ou desmarca um prédio como trabalhado neste ciclo (LGPD-safe: apenas timestamp macro do prédio)
   */
  async acaoAlternarPredioTrabalhado(idPredio, numeroTerritorio, trabalhado) {
    const chave = `predio:${idPredio}`;
    const p = this.acharPredio(numeroTerritorio, idPredio);
    const anterior = p ? { trabalhado: p.trabalhadoNesteCiclo, data: p.ultimaDataConclusao } : null;
    const redesenhar = () => {
      this.renderizarCardsTerritorios();
      this.renderizarMeusTerritorios();
      if (MapaTerritorios.territorioModalAtual === Number(numeroTerritorio)) {
        MapaTerritorios.abrirModalTerritorio(Number(numeroTerritorio), idPredio);
      }
      ModalPredios.atualizarSeAberto(numeroTerritorio);
    };

    // Otimista: a tela muda na hora; o servidor confirma (ou desfaz) em seguida
    if (p) {
      p.trabalhadoNesteCiclo = Boolean(trabalhado);
      p.ultimaDataConclusao = trabalhado ? this.dataDeHojeIso() : "";
      redesenhar();
      this.agendarSalvarRetrato();
    }

    try {
      const res = await this.enviarProgresso(chave, "predios/marcar-trabalhado", {
        idPredio,
        numeroTerritorio: Number(numeroTerritorio),
        trabalhado: Boolean(trabalhado)
      });
      if (res.enfileirado) return this.avisarGuardadoNoAparelho();
      // Só acerta com a resposta se não houver marcação mais nova deste prédio a caminho
      const dataServidor = res.ultimaDataConclusao || "";
      if (p && !this.haEscritaPendente(chave) &&
          (p.trabalhadoNesteCiclo !== Boolean(res.trabalhado) || p.ultimaDataConclusao !== dataServidor)) {
        p.trabalhadoNesteCiclo = Boolean(res.trabalhado);
        p.ultimaDataConclusao = dataServidor;
        redesenhar();
        this.agendarSalvarRetrato();
      }
      Utils.mostrarToast(res.mensagem, "sucesso");
    } catch (err) {
      if (p && anterior && !this.haEscritaPendente(chave)) {
        p.trabalhadoNesteCiclo = anterior.trabalhado;
        p.ultimaDataConclusao = anterior.data;
        redesenhar();
        this.agendarSalvarRetrato();
      }
      Utils.mostrarToast(err.message, "erro");
    }
  },

  acharPonto(numeroTerritorio, idPonto) {
    const t = this.territorios.find(item => Number(item.numero) === Number(numeroTerritorio));
    return t && Array.isArray(t.pontosRurais) ? t.pontosRurais.find(p => p.idPonto === idPonto) || null : null;
  },

  /** Casa do interior visitada (ou desfeita): tela na hora, servidor depois; sem rede vai para a fila. */
  async acaoAlternarPontoVisitado(idPonto, numeroTerritorio, visitado) {
    const chave = `ponto:${idPonto}`;
    const p = this.acharPonto(numeroTerritorio, idPonto);
    const anterior = p ? p.visitadoEm : "";
    const t = this.territorios.find(item => Number(item.numero) === Number(numeroTerritorio));
    const redesenhar = () => {
      if (MapaTerritorios.modalMap) MapaTerritorios.modalMap.closePopup();
      if (t && MapaTerritorios.territorioModalAtual === Number(numeroTerritorio)) MapaTerritorios.renderizarPontosRuraisModal(t);
      this.renderizarMeusTerritorios();
    };
    if (p) {
      p.visitadoEm = visitado ? this.dataDeHojeIso() : "";
      redesenhar();
      this.agendarSalvarRetrato();
    }
    try {
      const res = await this.enviarProgresso(chave, "pontos/marcar-visitado", { idPonto, numeroTerritorio: Number(numeroTerritorio), visitado: Boolean(visitado) });
      if (res.enfileirado) return this.avisarGuardadoNoAparelho();
      if (p && !this.haEscritaPendente(chave) && p.visitadoEm !== (res.visitadoEm || "")) {
        p.visitadoEm = res.visitadoEm || "";
        redesenhar();
        this.agendarSalvarRetrato();
      }
      Utils.mostrarToast(res.mensagem, "sucesso");
    } catch (err) {
      if (p && !this.haEscritaPendente(chave)) {
        p.visitadoEm = anterior;
        redesenhar();
        this.agendarSalvarRetrato();
      }
      Utils.mostrarToast(err.message, "erro");
    }
  },

  /** Painel admin: envia o JSON gerado por scripts/rurais/importar-pontos-kmz.js. */
  async acaoImportarPontosRurais() {
    const entrada = document.getElementById("arquivo-pontos-rurais");
    const status = document.getElementById("status-pontos-rurais");
    const arquivo = entrada && entrada.files && entrada.files[0];
    const avisar = (msg, erro) => { if (status) { status.textContent = msg; status.className = erro ? "text-[11px] text-[#b3261e]" : "text-[11px] text-slate-600"; } };
    if (!arquivo) return avisar("Escolha o arquivo .json gerado pelo script de importação.", true);
    let dados;
    try {
      dados = JSON.parse(await arquivo.text());
    } catch (e) {
      return avisar("Arquivo inválido: não é um JSON.", true);
    }
    if (!dados || dados.tipo !== "pontos-rurais" || !Array.isArray(dados.pontos)) {
      return avisar("Este arquivo não é uma exportação de casas rurais (scripts/rurais/importar-pontos-kmz.js).", true);
    }
    avisar(`Enviando ${dados.pontos.length} ponto(s)…`);
    try {
      const res = await ApiClient.request("admin/pontos/importar", { pontos: dados.pontos });
      avisar(`${res.mensagem} Visitas preservadas: ${res.visitasPreservadas || 0}.`);
      Utils.mostrarToast(res.mensagem, "sucesso");
      if (entrada) entrada.value = "";
      this.sincronizarDados({ silencioso: true });
    } catch (err) {
      avisar(err.message, true);
    }
  },

  acharPredio(numeroTerritorio, idPredio) {
    const t = this.territorios.find(item => Number(item.numero) === Number(numeroTerritorio));
    return t && Array.isArray(t.predios) ? t.predios.find(item => item.idPredio === idPredio) || null : null;
  },

  dataDeHojeIso() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  },

  /**
   * Envia uma escrita de progresso (prédio, apartamentos, quadras). Escritas da mesma chave saem
   * em série, na ordem em que foram feitas, para a última marcação ser a que vale no servidor.
   * Sem conexão, a escrita fica na fila do aparelho e a resposta é { enfileirado: true }.
   */
  enviarProgresso(chave, rota, payload) {
    this._pendentesPorChave[chave] = (this._pendentesPorChave[chave] || 0) + 1;
    const anterior = this._seriePorChave[chave] || Promise.resolve();
    const email = this.usuarioAtual ? this.usuarioAtual.email : "";
    // Modo local aberto sem login (retrato do aparelho ou "Abrir sem internet"): a marcação só
    // sobe depois que a pessoa entrar e confirmar que foi ela (achado F4 do scan de segurança)
    const semLogin = this.modoLocal && this._origemModoLocal !== "sessao";
    const atual = anterior.catch(() => {}).then(() => FilaEscrita.enviar(rota, payload, chave, email, { semLogin }));
    this._seriePorChave[chave] = atual;
    const concluir = () => {
      this._pendentesPorChave[chave]--;
      if (this._pendentesPorChave[chave] <= 0) {
        delete this._pendentesPorChave[chave];
        delete this._seriePorChave[chave];
      }
    };
    atual.then(concluir, concluir);
    return atual;
  },

  /** true enquanto houver outra escrita da mesma chave ainda sem resposta. */
  haEscritaPendente(chave) {
    return (this._pendentesPorChave[chave] || 0) > 0;
  },

  /**
   * Converte o texto digitado ("101, 102 201") em identificadores de apartamento válidos
   */
  interpretarApartamentosDigitados(texto) {
    const validos = [];
    const invalidos = [];
    for (const parte of String(texto || "").split(/[,;\n]+|\s+/)) {
      const rotulo = parte.toUpperCase().trim();
      if (!rotulo) continue;
      if (/^[A-Z0-9][A-Z0-9\-]{0,9}$/.test(rotulo)) validos.push(rotulo);
      else invalidos.push(parte.trim());
    }
    return { validos, invalidos };
  },

  async salvarApartamentosPredio(idPredio, numeroTerritorio, novaLista) {
    const chave = `aptos:${idPredio}`;
    const p = this.acharPredio(numeroTerritorio, idPredio);
    const anterior = p && Array.isArray(p.aptosTrabalhados) ? p.aptosTrabalhados.slice() : [];
    const redesenhar = () => {
      this.renderizarCardsTerritorios();
      this.renderizarMeusTerritorios();
      if (MapaTerritorios.territorioModalAtual === Number(numeroTerritorio)) {
        MapaTerritorios.atualizarListaPrediosModal(idPredio);
      }
      ModalPredios.atualizarSeAberto(numeroTerritorio);
    };

    // Otimista: a lista aparece na hora, na mesma ordem que o servidor devolveria
    if (p) {
      p.aptosTrabalhados = novaLista.slice().sort((a, b) => String(a).localeCompare(String(b), "pt-BR", { numeric: true }));
      redesenhar();
      this.agendarSalvarRetrato();
    }

    try {
      const res = await this.enviarProgresso(chave, "predios/marcar-apartamentos", {
        idPredio,
        numeroTerritorio: Number(numeroTerritorio),
        apartamentos: novaLista
      });
      if (res.enfileirado) { this.avisarGuardadoNoAparelho(); return true; }
      const listaServidor = Array.isArray(res.aptosTrabalhados) ? res.aptosTrabalhados : [];
      if (p && !this.haEscritaPendente(chave) && JSON.stringify(p.aptosTrabalhados) !== JSON.stringify(listaServidor)) {
        p.aptosTrabalhados = listaServidor;
        redesenhar();
        this.agendarSalvarRetrato();
      }
      return true;
    } catch (err) {
      if (p && !this.haEscritaPendente(chave)) {
        p.aptosTrabalhados = anterior;
        redesenhar();
        this.agendarSalvarRetrato();
      }
      Utils.mostrarToast(err.message, "erro");
      return false;
    }
  },

  /**
   * Registra apartamentos já trabalhados de um prédio (apenas o número da unidade, sem dados de moradores).
   * O histórico é mantido entre devoluções até que todos os prédios do cartão sejam concluídos.
   */
  async acaoAdicionarApartamentos(idPredio, numeroTerritorio, origem) {
    // origem: o campo (Enter) ou o botão "Adicionar"; o campo é o do mesmo bloco do prédio
    // (modal de prédios ou lista do mapa)
    let campo = origem instanceof HTMLInputElement ? origem : null;
    const escopo = !campo && origem && origem.closest ? origem.closest("[data-escopo-aptos]") : null;
    if (!campo && escopo) campo = escopo.querySelector("input[data-apto-input]");
    if (!campo) {
      campo = Array.from(document.querySelectorAll("#modal-predios-lista input[data-apto-input]"))
        .find(el => el.dataset.aptoInput === idPredio);
    }
    if (!campo || campo.disabled) return;

    const { validos, invalidos } = this.interpretarApartamentosDigitados(campo.value);
    if (invalidos.length) {
      this.mostrarErroCampoApto(campo, `Identificação inválida: ${invalidos.slice(0, 3).join(", ")}. Use até 10 letras/números por apartamento (ex.: 101, 12B).`);
      return;
    }
    if (!validos.length) {
      this.mostrarErroCampoApto(campo, "Digite o número de um ou mais apartamentos antes de adicionar (ex.: 101, 102).");
      return;
    }
    this.limparErroCampoApto(campo);

    const t = this.territorios.find(item => Number(item.numero) === Number(numeroTerritorio));
    const p = t && Array.isArray(t.predios) ? t.predios.find(item => item.idPredio === idPredio) : null;
    if (!p) return;

    const atuais = Array.isArray(p.aptosTrabalhados) ? p.aptosTrabalhados : [];
    const novaLista = Array.from(new Set([...atuais, ...validos]));
    if (novaLista.length === atuais.length) {
      Utils.mostrarToast("Esses apartamentos já estavam registrados.", "aviso");
      campo.value = "";
      return;
    }

    campo.disabled = true;
    const ok = await this.salvarApartamentosPredio(idPredio, numeroTerritorio, novaLista);
    if (ok) {
      if (!this.semConexao()) Utils.mostrarToast(`${novaLista.length - atuais.length} apartamento(s) registrado(s) como trabalhado(s).`, "sucesso");
    } else {
      campo.disabled = false;
    }
  },

  /**
   * Aviso junto ao campo de apartamentos (o toast no canto da tela fica escondido pelo teclado
   * do celular). Usa o parágrafo [data-apto-erro] do mesmo prédio quando existe; senão, o toast.
   */
  mostrarErroCampoApto(campo, mensagem) {
    campo.setAttribute("aria-invalid", "true");
    campo.classList.add("campo-invalido");
    const escopo = campo.closest ? campo.closest("[data-escopo-aptos]") : null;
    const aviso = escopo ? escopo.querySelector("[data-apto-erro]") : null;
    if (aviso) {
      aviso.textContent = mensagem;
      aviso.hidden = false;
    } else {
      Utils.mostrarToast(mensagem, "aviso");
    }
    campo.focus();
  },

  limparErroCampoApto(campo) {
    if (!campo) return;
    campo.removeAttribute("aria-invalid");
    campo.classList.remove("campo-invalido");
    const escopo = campo.closest ? campo.closest("[data-escopo-aptos]") : null;
    const aviso = escopo ? escopo.querySelector("[data-apto-erro]") : null;
    if (aviso) {
      aviso.textContent = "";
      aviso.hidden = true;
    }
  },

  async acaoRemoverApartamento(idPredio, numeroTerritorio, apto) {
    const t = this.territorios.find(item => Number(item.numero) === Number(numeroTerritorio));
    const p = t && Array.isArray(t.predios) ? t.predios.find(item => item.idPredio === idPredio) : null;
    if (!p || !Array.isArray(p.aptosTrabalhados)) return;
    const novaLista = p.aptosTrabalhados.filter(a => a !== apto);
    if (novaLista.length === p.aptosTrabalhados.length) return;
    const ok = await this.salvarApartamentosPredio(idPredio, numeroTerritorio, novaLista);
    if (ok && !this.semConexao()) Utils.mostrarToast(`Apartamento ${apto} removido da lista.`, "sucesso");
  },

  /**
   * Abre o mapa do cartão já no modo de marcar quadras trabalhadas
   */
  acaoMarcarQuadras(numero) {
    MapaTerritorios.abrirModalTerritorio(Number(numero));
    if (MapaTerritorios.territorioModalAtual === Number(numero) && !MapaTerritorios.quadrasEdicao) {
      MapaTerritorios.iniciarEdicaoQuadras();
    }
  },

  /**
   * Salva os alfinetes de quadras trabalhadas do cartão em edição (substitui o conjunto anterior)
   */
  async acaoSalvarQuadras() {
    const edicao = MapaTerritorios.quadrasEdicao;
    if (!edicao) return;
    const chave = `quadras:${edicao.numero}`;
    const t = this.territorios.find(item => Number(item.numero) === edicao.numero);
    const anterior = t && Array.isArray(t.quadrasTrabalhadas) ? t.quadrasTrabalhadas : [];
    const redesenhar = () => {
      MapaTerritorios.renderizarQuadrasModal();
      this.renderizarCardsTerritorios();
      this.renderizarMeusTerritorios();
    };

    // Otimista: fecha a edição e mostra os alfinetes como salvos; o servidor confirma em seguida
    if (t) t.quadrasTrabalhadas = edicao.pinos.map(pino => ({ lat: pino.lat, lng: pino.lng }));
    MapaTerritorios.quadrasEdicao = null;
    redesenhar();
    this.agendarSalvarRetrato();

    try {
      const res = await this.enviarProgresso(chave, "quadras/salvar", {
        numeroTerritorio: edicao.numero,
        pinos: edicao.pinos
      });
      if (res.enfileirado) return this.avisarGuardadoNoAparelho();
      if (t && !this.haEscritaPendente(chave)) {
        t.quadrasTrabalhadas = Array.isArray(res.quadrasTrabalhadas) ? res.quadrasTrabalhadas : [];
        redesenhar();
        this.agendarSalvarRetrato();
      }
      Utils.mostrarToast(res.mensagem, "sucesso");
    } catch (err) {
      if (!this.haEscritaPendente(chave)) {
        if (t) t.quadrasTrabalhadas = anterior;
        // Devolve a edição recusada para o dirigente corrigir, se ele ainda estiver neste cartão
        if (!MapaTerritorios.quadrasEdicao && MapaTerritorios.territorioModalAtual === edicao.numero) {
          MapaTerritorios.quadrasEdicao = edicao;
        }
        redesenhar();
        this.agendarSalvarRetrato();
      }
      Utils.mostrarToast(err.message, "erro");
    }
  },

  async carregarMeuHistorico() {
    const tbody = document.getElementById("tbody-meu-historico");
    tbody.innerHTML = `<tr><td colspan="4" class="py-4 px-4 text-slate-500">Carregando histórico...</td></tr>`;
    try {
      const res = await ApiClient.request("movimentacoes/minhas");
      const hist = res.historico || [];
      if (!hist.length) {
        tbody.innerHTML = `<tr><td colspan="4" class="py-4 px-4 text-slate-500">Nenhuma movimentação encontrada para seu usuário.</td></tr>`;
        return;
      }
      tbody.innerHTML = hist.map(h => `
        <tr class="hover:bg-slate-50">
          <td class="py-2.5 px-4 text-slate-600">${Utils.escapeHtml(h.dataFormatada)}</td>
          <td class="py-2.5 px-4 font-bold text-slate-900">Território ${Number(h.numeroTerritorio)}</td>
          <td class="py-2.5 px-4">
            <span class="px-2.5 py-0.5 rounded-full text-[10px] font-bold ${
              h.acao === "Solicitar"
                ? "bg-[#fef7e0] text-[#b06000]"
                : h.acao === "Cancelado_NaoIniciado" || h.acao === "Transferido"
                ? "bg-slate-100 text-slate-600"
                : "bg-[#e6f4ea] text-[#146c2e]"
            }">
              ${Utils.escapeHtml(h.acao === "Cancelado_NaoIniciado" ? "Devolvido (Não Iniciado)" : h.acao === "Transferido" ? "Transferido a outro dirigente" : h.acao)}
            </span>
          </td>
          <td class="py-2.5 px-4 text-slate-500">${Utils.escapeHtml(h.tipo)}</td>
        </tr>
      `).join("");
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="4" class="py-4 px-4 text-[#b3261e]">${Utils.escapeHtml(err.message)}</td></tr>`;
    }
  },

  async carregarDadosAdmin() {
    if (!this.pode("usuarios.gerenciar")) return this.carregarAuditoria();
    try {
      const [resUsers, resAudit] = await Promise.all([
        ApiClient.request("admin/usuarios/listar"),
        ApiClient.request("admin/auditoria"),
        this.carregarRevisoesPredios()
      ]);

      this.usuariosAdmin = resUsers.usuarios || [];
      document.getElementById("count-usuarios").textContent = this.usuariosAdmin.length;
      this.preencherFormsDesignacao();

      const tbodyUsers = document.getElementById("tbody-admin-usuarios");
      tbodyUsers.innerHTML = this.usuariosAdmin.map((u, idx) => `
        <tr class="hover:bg-slate-50">
          <td class="py-2 px-3 font-semibold text-slate-900">${Utils.escapeHtml(u.nome)}</td>
          <td class="py-2 px-3 text-slate-600">${Utils.escapeHtml(u.email)}</td>
          <td class="py-2 px-3">
            <span class="px-2 py-0.5 rounded-full text-[10px] font-bold ${u.perfil === "ADMIN" ? "bg-[#fef7e0] text-[#b06000]" : u.perfil === "SUPERVISOR" ? "bg-[#e6f4ea] text-[#146c2e]" : "bg-slate-100 text-slate-700"}">
              ${Utils.escapeHtml(u.perfil)}
            </span>
          </td>
          <td class="py-2 px-3">
            <span class="px-2 py-0.5 rounded-full text-[10px] font-bold ${u.status === "ATIVO" ? "bg-[#e6f4ea] text-[#146c2e]" : "bg-[#fce8e6] text-[#b3261e]"}">
              ${Utils.escapeHtml(u.status)}
            </span>
          </td>
          <td class="py-2 px-3 text-slate-500 text-[11px]">${Utils.escapeHtml(u.ultimaAtividade || "-")}</td>
          <td class="py-2 px-3">
            <button data-acao="editar-usuario" data-idx="${idx}" class="text-[#0b57d0] hover:underline font-semibold">Editar</button>
          </td>
        </tr>
      `).join("");

      this.renderizarAuditoria(resAudit.logs || []);
    } catch (err) {
      Utils.mostrarToast(err.message, "erro");
    }
  },

  async carregarAuditoria() {
    try {
      const res = await ApiClient.request("admin/auditoria");
      this.renderizarAuditoria(res.logs || []);
    } catch (err) {
      Utils.mostrarToast(err.message, "erro");
    }
  },

  renderizarAuditoria(logs) {
    try {
      const tbodyAudit = document.getElementById("tbody-admin-auditoria");
      tbodyAudit.innerHTML = logs.map(l => `
        <tr class="hover:bg-slate-50">
          <td class="py-2 px-3 text-slate-500 whitespace-nowrap">${Utils.escapeHtml(l.dataHora)}</td>
          <td class="py-2 px-3 font-medium text-slate-900">${Utils.escapeHtml(l.usuario)}</td>
          <td class="py-2 px-3 text-slate-600">${Utils.escapeHtml(l.email)}</td>
          <td class="py-2 px-3 font-semibold text-[#0b57d0]">${Utils.escapeHtml(l.acao)}</td>
          <td class="py-2 px-3 text-center text-slate-700">${Utils.escapeHtml(l.territorio)}</td>
          <td class="py-2 px-3">
            <span class="px-2 py-0.5 rounded-full text-[10px] font-bold ${l.resultado === "SUCESSO" ? "bg-[#e6f4ea] text-[#146c2e]" : "bg-[#fce8e6] text-[#b3261e]"}">
              ${Utils.escapeHtml(l.resultado)}
            </span>
          </td>
          <td class="py-2 px-3 text-slate-500">${Utils.escapeHtml(l.detalhes)}</td>
        </tr>
      `).join("");
    } catch (err) {
      Utils.mostrarToast(err.message, "erro");
    }
  },

  /**
   * Revisões de cadastro de prédios (como pull requests): pendentes com antes → depois e
   * Aprovar/Recusar; as decididas ficam em "Revisões recentes".
   */
  async carregarRevisoesPredios() {
    const lista = document.getElementById("lista-revisoes-predios");
    if (!lista) return;
    try {
      const res = await ApiClient.request("admin/predios/revisoes");
      const pendentes = res.pendentes || [];
      document.getElementById("count-revisoes-predios").textContent = pendentes.length;
      this.definirContagemRevisoes(pendentes.length);
      const n = v => (Number(v) > 0 ? String(Number(v)) : "—");
      const diff = (rotulo, antes, depois) => {
        const mudou = n(antes) !== n(depois);
        return `<span class="rv-diff ${mudou ? "mudou" : ""}">${rotulo}: <s>${n(antes)}</s> → <b>${n(depois)}</b></span>`;
      };
      lista.innerHTML = pendentes.length ? pendentes.map(r => `
        <article class="rv-item">
          <div class="rv-topo">
            <div>
              <p class="rv-titulo">${Utils.escapeHtml(r.nomeEdificio)} <span>• Território ${Number(r.numeroTerritorio)} • ${Utils.escapeHtml(r.idPredio)}</span></p>
              <p class="rv-meta">${Utils.escapeHtml(r.endereco)}${r.endereco ? " • " : ""}sugerido por ${Utils.escapeHtml(r.autor)} em ${Utils.escapeHtml(r.criadaEm)}</p>
            </div>
          </div>
          <div class="rv-diffs">
            ${diff("Andares", r.antes.andares, r.proposto.andares)}
            ${diff("Aptos por andar", r.antes.aptosPorAndar, r.proposto.aptosPorAndar)}
            ${diff("Total", r.antes.apartamentos, r.proposto.apartamentos)}
          </div>
          ${r.observacao ? `<p class="rv-obs">“${Utils.escapeHtml(r.observacao)}”</p>` : ""}
          ${r.cadastroMudou && r.atual ? `<p class="rv-alerta">⚠️ O cadastro mudou depois desta sugestão (hoje: ${n(r.atual.andares)} andares, ${n(r.atual.aptosPorAndar)} por andar, ${n(r.atual.apartamentos)} no total).</p>` : ""}
          <div class="rv-acoes">
            <input type="text" maxlength="200" data-revisao-motivo="${Utils.escapeHtml(r.idRevisao)}" placeholder="Comentário (opcional; aparece no histórico)" />
            <button type="button" data-acao="revisao-decidir" data-id-revisao="${Utils.escapeHtml(r.idRevisao)}" data-decisao="APROVAR" class="rv-aprovar">✓ Aprovar</button>
            <button type="button" data-acao="revisao-decidir" data-id-revisao="${Utils.escapeHtml(r.idRevisao)}" data-decisao="RECUSAR" class="rv-recusar">Recusar</button>
          </div>
        </article>`).join("")
        : `<p class="p-4 text-xs text-slate-500">Nenhuma sugestão aguardando revisão.</p>`;

      const decididas = res.decididas || [];
      document.getElementById("lista-revisoes-predios-decididas").innerHTML = decididas.length ? decididas.map(r => `
        <p class="rv-historico">
          <span class="rv-status ${r.status === "APROVADA" ? "ok" : "nao"}">${r.status === "APROVADA" ? "Aprovada" : "Recusada"}</span>
          ${Utils.escapeHtml(r.nomeEdificio)} (T-${Number(r.numeroTerritorio)}): ${n(r.proposto.andares)} × ${n(r.proposto.aptosPorAndar)}
          • ${Utils.escapeHtml(r.autor)} → ${Utils.escapeHtml(r.revisor)} em ${Utils.escapeHtml(r.revisadaEm)}${r.motivo ? ` • “${Utils.escapeHtml(r.motivo)}”` : ""}
        </p>`).join("")
        : `<p class="p-4 text-xs text-slate-500">Nenhuma revisão ainda.</p>`;
    } catch (err) {
      lista.innerHTML = `<p class="p-4 text-xs text-[#b3261e]">${Utils.escapeHtml(err.message)}</p>`;
    }
  },

  async acaoRevisarCadastroPredio(idRevisao, decisao) {
    const campo = document.querySelector(`input[data-revisao-motivo="${CSS.escape(idRevisao)}"]`);
    try {
      const res = await ApiClient.request("admin/predios/revisar", { idRevisao, decisao, motivo: campo ? campo.value : "" });
      Utils.mostrarToast(res.mensagem || "Revisão registrada.", "sucesso");
    } catch (err) {
      Utils.mostrarToast(err.message, "erro");
    }
    await this.carregarRevisoesPredios();
    if (decisao === "APROVAR") this.sincronizarDados({ silencioso: true });
  },

  /** Selo no botão do painel admin com o número de sugestões pendentes. */
  definirContagemRevisoes(qtd) {
    const nav = document.getElementById("nav-btn-admin");
    if (!nav) return;
    let selo = nav.querySelector(".selo-revisoes");
    if (!qtd) { if (selo) selo.remove(); return; }
    if (!selo) {
      selo = document.createElement("span");
      selo.className = "selo-revisoes";
      nav.appendChild(selo);
    }
    selo.textContent = String(qtd);
    selo.title = `${qtd} sugestão(ões) de cadastro de prédio aguardando revisão`;
  },

  /** Conta as sugestões pendentes a partir da listagem (para o selo do ADMIN). */
  atualizarContagemRevisoes() {
    if (!this.pode("predios.revisar")) return;
    let qtd = 0;
    for (const t of this.territorios || []) for (const p of t.predios || []) if (p.revisaoPendente) qtd++;
    this.definirContagemRevisoes(qtd);
  },

  preencherFormUsuario(idx) {
    const u = this.usuariosAdmin[idx];
    if (!u) return;
    document.getElementById("usr-nome").value = u.nome;
    document.getElementById("usr-email").value = u.email;
    document.getElementById("usr-perfil").value = u.perfil;
    document.getElementById("usr-status").value = u.status;
  },

  async salvarUsuarioWhitelist() {
    const dadosUsuario = {
      nome: document.getElementById("usr-nome").value.trim(),
      email: document.getElementById("usr-email").value.trim(),
      perfil: document.getElementById("usr-perfil").value,
      status: document.getElementById("usr-status").value
    };

    try {
      let res;
      try {
        res = await ApiClient.request("admin/usuarios/salvar", { dadosUsuario });
      } catch (err) {
        if (!(err.codigo === 409 && err.dados && err.dados.confirmacaoNecessaria)) throw err;
        const lista = (err.dados.territorios || []).map(t => `<li>Território ${Number(t.numero)} — ${Utils.escapeHtml(t.bairro || "")}</li>`).join("");
        const ok = await ModalM3.confirmar({
          icone: "⚠️",
          titulo: `Inativar ${dadosUsuario.nome}?`,
          subtituloHtml: `<p>Esta pessoa está com cartões em campo. Ao confirmar, eles serão devolvidos (como trabalho incompleto) e o registro fica na Auditoria.</p><ul class="list-disc pl-5 mt-2">${lista}</ul>`,
          textoConfirmar: "Inativar e devolver",
          textoCancelar: "Cancelar",
          variante: "perigo"
        });
        if (!ok) return;
        res = await ApiClient.request("admin/usuarios/salvar", { dadosUsuario: Object.assign({ forcar: true }, dadosUsuario) });
      }
      Utils.mostrarToast(res.mensagem, "sucesso");
      document.getElementById("form-admin-usuario").reset();
      if (res.devolvidos && res.devolvidos.length) this._versaoListagem = "";
      await this.carregarDadosAdmin();
      if (res.devolvidos && res.devolvidos.length) await this.sincronizarDados({ silencioso: true });
    } catch (err) {
      Utils.mostrarToast(err.message, "erro");
    }
  },

  /**
   * Preenche as listas dos formulários "Designar" (cartões fora de campo) e "Transferir"
   * (cartões em campo) e a lista de dirigentes ATIVOS. Mantém a seleção atual quando possível.
   */
  preencherFormsDesignacao(opcoes) {
    const selTerrDesignar = document.getElementById("designar-territorio");
    const selTerrTransferir = document.getElementById("transferir-territorio");
    if (!selTerrDesignar || !selTerrTransferir) return;

    const porNumero = (a, b) => Number(a.numero) - Number(b.numero);
    const rotuloStatus = t => t.statusReal === "RECENTE"
      ? `em descanso desde ${Utils.formatarDataBr(t.ultimaData)}`
      : (t.ultimaAcao === "Devolver" ? `disponível, devolvido em ${Utils.formatarDataBr(t.ultimaData)}` : "disponível, nunca trabalhado");
    const opcao = (valor, texto) => `<option value="${Utils.escapeHtml(String(valor))}">${Utils.escapeHtml(texto)}</option>`;
    const manter = (sel, html, preferido) => {
      const anterior = preferido !== undefined ? String(preferido) : sel.value;
      sel.innerHTML = html;
      if (anterior && [...sel.options].some(o => o.value === anterior)) sel.value = anterior;
    };

    const foraDeCampo = this.territorios.filter(t => t.statusReal !== "OCUPADO").sort(porNumero);
    const emCampo = this.territorios.filter(t => t.statusReal === "OCUPADO").sort(porNumero);
    manter(selTerrDesignar, opcao("", foraDeCampo.length ? "Selecione o território..." : "Nenhum território fora de campo") +
      foraDeCampo.map(t => opcao(t.numero, `T-${t.numero} — ${t.bairro} (${rotuloStatus(t)})`)).join(""));
    manter(selTerrTransferir, opcao("", emCampo.length ? "Selecione o território..." : "Nenhum território em campo") +
      emCampo.map(t => opcao(t.numero, `T-${t.numero} — ${t.bairro} (com ${t.dirigente || "dirigente"})`)).join(""),
      opcoes && opcoes.transferir);

    const ativos = (this.usuariosAdmin || [])
      .filter(u => u.status === "ATIVO" && u.nome)
      .sort((a, b) => a.nome.localeCompare(b.nome, "pt-BR"));
    const htmlDirigentes = opcao("", "Selecione o dirigente...") + ativos.map(u => opcao(u.email, `${u.nome} (${u.email})`)).join("");
    for (const id of ["designar-dirigente", "transferir-dirigente"]) {
      const sel = document.getElementById(id);
      if (sel) manter(sel, htmlDirigentes);
    }

    const inputData = document.getElementById("designar-data");
    if (inputData) {
      inputData.max = this.dataDeHojeIso();
      if (!inputData.value) inputData.value = this.dataDeHojeIso();
    }
    this.atualizarDicasDesignacao();
  },

  /** Avisos sob os seletores: cartão em descanso (designar) e início mantido (transferir). */
  atualizarDicasDesignacao() {
    const achar = id => {
      const valor = document.getElementById(id)?.value;
      return valor ? this.territorios.find(t => String(t.numero) === valor) : null;
    };

    const tDesignar = achar("designar-territorio");
    const aviso = document.getElementById("designar-aviso");
    const inputData = document.getElementById("designar-data");
    if (inputData) inputData.min = tDesignar && tDesignar.ultimaAcao === "Devolver" ? tDesignar.ultimaData : "";
    if (aviso) {
      const emDescanso = tDesignar && tDesignar.statusReal === "RECENTE";
      aviso.textContent = emDescanso
        ? `⚠️ Este cartão está em descanso (devolvido em ${Utils.formatarDataBr(tDesignar.ultimaData)}). A designação ignora o período de descanso.`
        : "";
      aviso.classList.toggle("hidden", !emDescanso);
    }

    const tTransferir = achar("transferir-territorio");
    const info = document.getElementById("transferir-info");
    if (info) {
      info.textContent = tTransferir
        ? `Com ${tTransferir.dirigente || "dirigente"} desde ${Utils.formatarDataBr(tTransferir.ultimaData)}. Essa data de início será mantida.`
        : "";
    }
  },

  /** Atalho do painel de ocupados: abre o painel ADMIN com o cartão já escolhido em "Transferir". */
  abrirTransferenciaAdmin(numero) {
    if (!this.pode("territorios.designar")) return;
    this.alternarAba("tab-admin");
    this.preencherFormsDesignacao({ transferir: numero });
    const form = document.getElementById("form-admin-transferir");
    form?.scrollIntoView({ behavior: "smooth", block: "center" });
    document.getElementById("transferir-dirigente")?.focus({ preventScroll: true });
  },

  async designarTerritorioAdmin() {
    if (this.avisarSePrecisaDeConexao("Designar território")) return;
    const numero = document.getElementById("designar-territorio").value;
    const email = document.getElementById("designar-dirigente").value;
    const dataInicio = document.getElementById("designar-data").value;
    const t = this.territorios.find(item => String(item.numero) === numero);
    const dirigente = (this.usuariosAdmin || []).find(u => u.email === email);
    if (!t || !dirigente || !dataInicio) {
      Utils.mostrarToast("Selecione o território, o dirigente e a data de início.", "aviso");
      return;
    }
    if (dataInicio > this.dataDeHojeIso()) {
      Utils.mostrarToast("A data de início não pode ser no futuro.", "aviso");
      return;
    }

    const ok = await ModalM3.confirmar({
      icone: "📌",
      titulo: `Designar o Território ${Number(t.numero)}?`,
      subtituloHtml: `
        <p><strong>${Utils.escapeHtml(t.bairro)}</strong> ficará com <strong>${Utils.escapeHtml(dirigente.nome)}</strong>,
        com início do trabalho em <strong>${Utils.formatarDataBr(dataInicio)}</strong>.</p>
        <p>A designação não depende da fila.${t.statusReal === "RECENTE" ? " O cartão está em descanso e sairá dele agora." : ""}</p>`,
      textoConfirmar: "Designar",
      textoCancelar: "Cancelar"
    });
    if (!ok) return;

    try {
      const res = await ApiClient.request("admin/territorios/designar", {
        numeroTerritorio: Number(t.numero),
        emailDirigente: dirigente.email,
        dataInicio
      });
      Utils.mostrarToast(res.mensagem, "sucesso");
      document.getElementById("designar-territorio").value = "";
      document.getElementById("designar-dirigente").value = "";
      document.getElementById("designar-data").value = "";
      await this.sincronizarDados({ silencioso: true });
      await this.carregarDadosAdmin();
    } catch (err) {
      Utils.mostrarToast(err.message, "erro");
    }
  },

  async transferirTerritorioAdmin() {
    if (this.avisarSePrecisaDeConexao("Transferir território")) return;
    const numero = document.getElementById("transferir-territorio").value;
    const email = document.getElementById("transferir-dirigente").value;
    const t = this.territorios.find(item => String(item.numero) === numero);
    const dirigente = (this.usuariosAdmin || []).find(u => u.email === email);
    if (!t || !dirigente) {
      Utils.mostrarToast("Selecione o território e o novo dirigente.", "aviso");
      return;
    }
    if ((t.emailDirigente && t.emailDirigente === dirigente.email) || (!t.emailDirigente && String(t.dirigente || "").toLowerCase() === dirigente.nome.toLowerCase())) {
      Utils.mostrarToast(`O Território ${Number(t.numero)} já está com ${dirigente.nome}.`, "aviso");
      return;
    }

    const ok = await ModalM3.confirmar({
      icone: "🔁",
      titulo: `Transferir o Território ${Number(t.numero)}?`,
      subtituloHtml: `
        <p><strong>${Utils.escapeHtml(t.bairro)}</strong> passa de <strong>${Utils.escapeHtml(t.dirigente || "dirigente atual")}</strong>
        para <strong>${Utils.escapeHtml(dirigente.nome)}</strong>.</p>
        <p>O início do trabalho continua em <strong>${Utils.formatarDataBr(t.ultimaData)}</strong> e o progresso marcado (quadras, prédios e casas) segue com o cartão.</p>`,
      textoConfirmar: "Transferir",
      textoCancelar: "Cancelar"
    });
    if (!ok) return;

    try {
      const res = await ApiClient.request("admin/territorios/transferir", {
        numeroTerritorio: Number(t.numero),
        emailDirigente: dirigente.email
      });
      Utils.mostrarToast(res.mensagem, "sucesso");
      document.getElementById("transferir-territorio").value = "";
      document.getElementById("transferir-dirigente").value = "";
      await this.sincronizarDados({ silencioso: true });
      await this.carregarDadosAdmin();
    } catch (err) {
      Utils.mostrarToast(err.message, "erro");
    }
  },

  async dispararLembretesAdmin() {
    const ok = await ModalM3.confirmar({
      icone: "📧",
      titulo: "Disparar lembretes por e-mail?",
      mensagem: "Serão enviados e-mails consolidados (com os mapas em PDF anexados) para todos os dirigentes que possuem territórios em aberto.",
      textoConfirmar: "Enviar E-mails",
      textoCancelar: "Cancelar"
    });
    if (!ok) return;

    try {
      Utils.mostrarToast("Enviando lembretes consolidados por e-mail...", "aviso");
      const res = await ApiClient.request("admin/lembretes/disparar", {});
      Utils.mostrarToast(res.mensagem, "sucesso");
      await this.carregarDadosAdmin();
    } catch (err) {
      Utils.mostrarToast(err.message, "erro");
    }
  },

  filtrarDashboardPorDirigente(nomeDirigente) {
    const input = document.getElementById("dash-search-ocupados");
    if (!input) return;
    input.value = input.value === nomeDirigente ? "" : nomeDirigente;
    this.renderizarDashboardOcupacao();
  },

  renderizarDashboardOcupacao() {
    const ocupados = this.territorios
      .filter(t => t.statusReal === "OCUPADO")
      .map(t => {
        const diasEmPosse = Utils.calcularDiasDesdeData(t.ultimaData);
        return {
          ...t,
          diasEmPosse: Number.isFinite(diasEmPosse) ? Math.max(0, diasEmPosse) : 0
        };
      })
      .sort((a, b) => {
        const tsA = Utils.obterTimestampData(a.ultimaData) || Infinity;
        const tsB = Utils.obterTimestampData(b.ultimaData) || Infinity;
        if (tsA !== tsB) return tsA - tsB;
        return Number(a.numero) - Number(b.numero);
      });

    const mapaPorDirigente = {};
    let somaDias = 0;
    let qtdAlerta = 0;

    for (const t of ocupados) {
      const dir = (t.dirigente || "Não informado").trim();
      mapaPorDirigente[dir] = (mapaPorDirigente[dir] || 0) + 1;
      somaDias += t.diasEmPosse;
      if (t.diasEmPosse > 60) qtdAlerta++;
    }

    const totalDirigentes = Object.keys(mapaPorDirigente).length;
    const mediaDias = ocupados.length ? Math.round(somaDias / ocupados.length) : 0;

    const elOcup = document.getElementById("dash-kpi-ocupados");
    const elDir = document.getElementById("dash-kpi-dirigentes");
    const elMedia = document.getElementById("dash-kpi-media-dias");
    const elAlerta = document.getElementById("dash-kpi-alerta");

    if (elOcup) elOcup.textContent = `${ocupados.length} / ${this.territorios.length}`;
    if (elDir) elDir.textContent = String(totalDirigentes);
    if (elMedia) elMedia.textContent = `${mediaDias} dias`;
    if (elAlerta) elAlerta.textContent = String(qtdAlerta);

    const chipsContainer = document.getElementById("dash-resumo-dirigentes");
    const buscaAtual = (document.getElementById("dash-search-ocupados")?.value || "").toLowerCase().trim();

    if (chipsContainer) {
      const entradasDirigentes = Object.entries(mapaPorDirigente).sort((a, b) => b[1] - a[1]);
      if (!entradasDirigentes.length) {
        chipsContainer.innerHTML = "";
      } else {
        chipsContainer.innerHTML = entradasDirigentes.map(([nome, qtd]) => {
          const ativo = buscaAtual === nome.toLowerCase();
          const nomeEscapado = Utils.escapeHtml(nome);
          // O nome vai como dado (data-*), nunca como código JS inline: impede XSS armazenado
          return `
            <button type="button" data-acao="filtrar-dirigente" data-dirigente="${nomeEscapado}"
              class="px-3 py-1 rounded-full text-[11px] font-semibold border transition flex items-center gap-1.5 ${
                ativo
                  ? "bg-[#0b57d0] text-white border-[#0b57d0]"
                  : "bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100"
              }">
              <span>👤 ${nomeEscapado}</span>
              <span class="px-1.5 py-0.2 rounded-full text-[10px] ${ativo ? "bg-white/20 text-white" : "bg-[#fef7e0] text-[#b06000]"} font-bold">${qtd}</span>
            </button>
          `;
        }).join("");
      }
    }

    const tbody = document.getElementById("tbody-dash-ocupados");
    if (!tbody) return;

    const filtrados = ocupados.filter(t => {
      if (!buscaAtual) return true;
      const texto = `${t.numero} ${t.bairro} ${t.dirigente || ""} ${t.tipo || ""}`.toLowerCase();
      return texto.includes(buscaAtual);
    });

    if (!filtrados.length) {
      tbody.innerHTML = `
        <tr>
          <td colspan="6" class="py-8 px-4 text-center text-slate-500 text-xs">
            Nenhum território ocupado encontrado para o filtro informado.
          </td>
        </tr>`;
      return;
    }

    tbody.innerHTML = filtrados.map(t => {
      let badgeTempoClass = "bg-[#e6f4ea] text-[#146c2e] border-[#a8dab5]";
      if (t.diasEmPosse > 60) {
        badgeTempoClass = "bg-[#fce8e6] text-[#b3261e] border-[#f6aea9]";
      } else if (t.diasEmPosse >= 30) {
        badgeTempoClass = "bg-[#fef7e0] text-[#b06000] border-[#f5d087]";
      }

      const qtdPredios = Array.isArray(t.predios) ? t.predios.length : 0;
      const btnMapa = t.wkt
        ? `<button data-acao="abrir-mapa" data-num="${Number(t.numero)}" class="px-3 py-1 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-semibold transition">🗺️ Mapa${qtdPredios ? ` (${qtdPredios})` : ""}</button>`
        : "";

      const podeDevolver = t.emMinhaPosse || this.pode("territorios.devolverAlheio");
      const btnDevolver = podeDevolver
        ? `<button data-acao="devolver" data-num="${Number(t.numero)}" class="px-3 py-1 rounded-full bg-[#0b57d0] hover:bg-[#0842a0] text-white text-[11px] font-semibold transition">Devolver</button>`
        : "";
      const btnTransferir = this.pode("territorios.designar")
        ? `<button data-acao="admin-transferir" data-num="${Number(t.numero)}" class="px-3 py-1 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-semibold transition">🔁 Transferir</button>`
        : "";

      return `
        <tr class="hover:bg-slate-50">
          <td class="py-2.5 px-4">
            <span class="font-bold text-slate-900">Território ${Number(t.numero)}</span>
            <span class="block text-[11px] text-slate-500">${Utils.escapeHtml(t.bairro)}</span>
          </td>
          <td class="py-2.5 px-4 text-slate-600">${Utils.escapeHtml(t.tipo)}</td>
          <td class="py-2.5 px-4">
            <span class="font-semibold text-[#b06000]">👤 ${Utils.escapeHtml(t.dirigente || "Dirigente")}</span>
          </td>
          <td class="py-2.5 px-4 text-slate-600 whitespace-nowrap">${Utils.formatarDataBr(t.ultimaData)}</td>
          <td class="py-2.5 px-4 whitespace-nowrap">
            <span class="px-2.5 py-0.5 rounded-full text-[10px] font-bold border ${badgeTempoClass}">
              ${t.diasEmPosse} dia(s)
            </span>
          </td>
          <td class="py-2.5 px-4 text-right whitespace-nowrap space-x-1">
            ${btnMapa}
            ${btnTransferir}
            ${btnDevolver}
          </td>
        </tr>
      `;
    }).join("");
  },

  inicializarSeletorAnoServico() {
    const select = document.getElementById("select-ano-servico");
    if (!select) return;

    const anos = Utils.obterAnosDeServicoDisponiveis();
    const anoPadrao = anos.find(a => a.vigente) || anos.find(a => a.anoInicio === 2025) || anos[0];

    select.innerHTML = anos.map(a => `
      <option value="${a.anoInicio}" ${a.anoInicio === anoPadrao.anoInicio ? "selected" : ""}>
        ${Utils.escapeHtml(a.label)}${a.vigente ? " — Atual" : ""}
      </option>
    `).join("");
  },

  async obterCiclosHistoricosParaRelatorio(anoInicio) {
    const possuiCiclosEmbutidos = this.territorios.some(t => Array.isArray(t.ciclos));
    if (possuiCiclosEmbutidos) {
      return [...this.territorios]
        .sort((a, b) => Number(a.numero) - Number(b.numero))
        .map(t => ({
          numero: t.numero,
          bairro: t.bairro,
          tipo: t.tipo,
          inativo: t.statusReal === "INATIVO",
          ciclos: Utils.filtrarCiclosPorAnoServico(t.ciclos || [], anoInicio)
        }))
        .filter(t => !t.inativo || t.ciclos.length > 0);
    }

    try {
      const res = await ApiClient.request("relatorios/ano-servico", { anoInicio });
      if (res && res.relatorio && Array.isArray(res.relatorio.territorios)) {
        return res.relatorio.territorios;
      }
    } catch (e) {}

    return [...this.territorios]
      .sort((a, b) => Number(a.numero) - Number(b.numero))
      .map(t => ({
        numero: t.numero,
        bairro: t.bairro,
        tipo: t.tipo,
        ciclos: Utils.filtrarCiclosPorAnoServico(t.ciclos || [], anoInicio)
      }));
  },

  async exportarRelatorioPdfAnoServico() {
    const selectAno = document.getElementById("select-ano-servico");
    const selectEscopo = document.getElementById("select-escopo-relatorio");
    const anoInicio = Number(selectAno?.value) || 2025;
    const anoFim = anoInicio + 1;
    const escopo = selectEscopo?.value || "TODOS";
    const periodoStr = `01/09/${anoInicio} a 31/08/${anoFim}`;

    Utils.mostrarToast(`Gerando relatório do Ano de Serviço ${periodoStr}...`, "aviso");

    const todosDoRelatorio = await this.obterCiclosHistoricosParaRelatorio(anoInicio);
    // Spec 03 / Q3: inativos com trabalho no ano vão para uma seção separada e não entram nos totais
    const inativosRelatorio = todosDoRelatorio.filter(t => t.inativo && t.ciclos && t.ciclos.length > 0);
    const dadosTerritorios = todosDoRelatorio.filter(t => !t.inativo);
    const filtrados = escopo === "TRABALHADOS"
      ? dadosTerritorios.filter(t => t.ciclos && t.ciclos.length > 0)
      : dadosTerritorios;

    const totalTerritoriosBase = dadosTerritorios.length;
    const totalTrabalhadosPeriodo = dadosTerritorios.filter(t => t.ciclos && t.ciclos.length > 0).length;
    const totalDesignacoesPeriodo = dadosTerritorios.reduce((acc, t) => acc + (t.ciclos ? t.ciclos.length : 0), 0);
    const dataEmissao = new Date().toLocaleString("pt-BR");

    const montarLinhas = lista => lista.map(t => {
      const ciclos = t.ciclos || [];
      if (!ciclos.length) {
        return `
          <tr>
            <td class="col-num">${Number(t.numero)}</td>
            <td>${Utils.escapeHtml(t.bairro)}</td>
            <td>${Utils.escapeHtml(t.tipo)}</td>
            <td class="sem-reg" colspan="3">Sem registro de trabalho neste Ano de Serviço</td>
          </tr>
        `;
      }

      return ciclos.map((c, idx) => `
        <tr>
          ${idx === 0 ? `<td class="col-num" rowspan="${ciclos.length}">${Number(t.numero)}</td>` : ""}
          ${idx === 0 ? `<td rowspan="${ciclos.length}">${Utils.escapeHtml(t.bairro)}</td>` : ""}
          ${idx === 0 ? `<td rowspan="${ciclos.length}">${Utils.escapeHtml(t.tipo)}</td>` : ""}
          <td><strong>${Utils.escapeHtml(c.dirigente || "-")}</strong></td>
          <td class="col-data">${c.dataDesignacao ? Utils.formatarDataBr(c.dataDesignacao) : "-"}</td>
          <td class="col-data">${
            c.dataConclusao
              ? Utils.formatarDataBr(c.dataConclusao)
              : `<span class="badge-campo">Em campo</span>`
          }</td>
        </tr>
      `).join("");
    }).join("");
    const linhasHtml = montarLinhas(filtrados);
    const linhasInativosHtml = montarLinhas(inativosRelatorio);

    const janelaPdf = window.open("", "_blank");
    if (!janelaPdf) {
      await ModalM3.alerta({
        icone: "🖨️",
        titulo: "Pop-up bloqueado pelo navegador",
        mensagem: "Permita a abertura de janelas pop-up para este site para visualizar e salvar o relatório em PDF."
      });
      return;
    }

    const htmlDocumento = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8" />
  <title>Registro de Designação de Território — Ano de Serviço ${anoInicio}/${anoFim}</title>
  <style>
    * { box-sizing: border-box; }
    body {
      font-family: "Inter", "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      color: #0f172a;
      background: #f8fafc;
      margin: 0;
      padding: 24px;
      font-size: 12px;
    }
    .toolbar {
      max-width: 960px;
      margin: 0 auto 16px auto;
      background: #0f172a;
      color: #f8fafc;
      padding: 12px 16px;
      border-radius: 12px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .toolbar button {
      cursor: pointer;
      border: none;
      padding: 8px 16px;
      border-radius: 999px;
      font-weight: 700;
      font-size: 12px;
    }
    .btn-print { background: #0b57d0; color: #ffffff; }
    .btn-close { background: #334155; color: #e2e8f0; }
    .sheet {
      max-width: 960px;
      margin: 0 auto;
      background: #ffffff;
      padding: 28px;
      border: 1px solid #cbd5e1;
      border-radius: 12px;
    }
    .header {
      border-bottom: 2px solid #0f172a;
      padding-bottom: 12px;
      margin-bottom: 16px;
      display: flex;
      justify-content: space-between;
      align-items: flex-end;
    }
    .header h1 {
      margin: 0;
      font-size: 18px;
      text-transform: uppercase;
      letter-spacing: 0.5px;
    }
    .header p {
      margin: 4px 0 0 0;
      color: #475569;
      font-size: 12px;
    }
    .kpis {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 10px;
      margin-bottom: 16px;
    }
    .kpi {
      border: 1px solid #cbd5e1;
      border-radius: 8px;
      padding: 8px 12px;
      background: #f8fafc;
    }
    .kpi span { display: block; font-size: 10px; color: #64748b; text-transform: uppercase; }
    .kpi strong { font-size: 16px; color: #0f172a; }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 11px;
    }
    th, td {
      border: 1px solid #94a3b8;
      padding: 6px 8px;
      text-align: left;
      vertical-align: middle;
    }
    th {
      background: #e2e8f0;
      font-weight: 700;
      text-transform: uppercase;
      font-size: 10px;
      color: #1e293b;
    }
    .col-num { width: 65px; text-align: center; font-weight: 700; }
    .col-data { width: 110px; text-align: center; }
    .sem-reg { color: #94a3b8; font-style: italic; text-align: center; }
    .badge-campo {
      display: inline-block;
      padding: 2px 6px;
      border-radius: 4px;
      background: #fef3c7;
      color: #92400e;
      font-weight: 700;
      font-size: 10px;
    }
    @media print {
      body { background: #ffffff; padding: 0; }
      .toolbar { display: none !important; }
      .sheet { border: none; padding: 0; max-width: 100%; }
      tr { page-break-inside: avoid; }
    }
  </style>
</head>
<body>
  <div class="toolbar">
    <div>
      <strong>Relatório Pronto (${periodoStr})</strong> — Clique em "Salvar como PDF / Imprimir".
    </div>
    <div>
      <button class="btn-print" type="button">🖨️ Salvar como PDF / Imprimir</button>
      <button class="btn-close" type="button">Fechar</button>
    </div>
  </div>

  <div class="sheet">
    <div class="header">
      <div>
        <h1>Registro de Designação de Território</h1>
        <p><strong>Ano de Serviço ${anoInicio}/${anoFim}:</strong> Período de ${periodoStr}</p>
      </div>
      <div style="text-align: right; font-size: 11px; color: #475569;">
        <div>Congregação Norte — Pato Branco</div>
        <div>Emitido em: ${Utils.escapeHtml(dataEmissao)}</div>
      </div>
    </div>

    <div class="kpis">
      <div class="kpi">
        <span>Total de Territórios</span>
        <strong>${totalTerritoriosBase}</strong>
      </div>
      <div class="kpi">
        <span>Trabalhados no Período</span>
        <strong>${totalTrabalhadosPeriodo} (${totalTerritoriosBase ? Math.round((totalTrabalhadosPeriodo / totalTerritoriosBase) * 100) : 0}%)</strong>
      </div>
      <div class="kpi">
        <span>Sem Trabalho no Período</span>
        <strong>${totalTerritoriosBase - totalTrabalhadosPeriodo}</strong>
      </div>
      <div class="kpi">
        <span>Designações no Ano de Serviço</span>
        <strong>${totalDesignacoesPeriodo}</strong>
      </div>
    </div>

    <table>
      <thead>
        <tr>
          <th class="col-num">Território</th>
          <th>Bairro / Descrição</th>
          <th>Tipo</th>
          <th>Designado a (Dirigente)</th>
          <th class="col-data">Data da Designação</th>
          <th class="col-data">Data da Conclusão</th>
        </tr>
      </thead>
      <tbody>
        ${linhasHtml}
      </tbody>
    </table>
    ${inativosRelatorio.length ? `
    <h3 style="margin:24px 0 8px 0;font-size:13px;">Territórios inativados com trabalho neste Ano de Serviço</h3>
    <table>
      <thead>
        <tr>
          <th class="col-num">Território</th>
          <th>Bairro / Descrição</th>
          <th>Tipo</th>
          <th>Designado a (Dirigente)</th>
          <th class="col-data">Data da Designação</th>
          <th class="col-data">Data da Conclusão</th>
        </tr>
      </thead>
      <tbody>
        ${linhasInativosHtml}
      </tbody>
    </table>` : ""}
  </div>

</body>
</html>`;

    janelaPdf.document.open();
    janelaPdf.document.write(htmlDocumento);
    janelaPdf.document.close();

    // A janela herda a CSP desta página (sem scripts inline): os botões são ligados daqui
    const btnImprimir = janelaPdf.document.querySelector(".btn-print");
    const btnFechar = janelaPdf.document.querySelector(".btn-close");
    if (btnImprimir) btnImprimir.addEventListener("click", () => janelaPdf.print());
    if (btnFechar) btnFechar.addEventListener("click", () => janelaPdf.close());
    setTimeout(() => { try { janelaPdf.focus(); janelaPdf.print(); } catch (e) {} }, 400);

    Utils.mostrarToast("Relatório PDF gerado com sucesso!", "sucesso");
  }
};

/**
 * Delegação central de cliques (substitui os onclick inline, permitindo CSP sem 'unsafe-inline').
 * Os botões declaram data-acao="..." e passam parâmetros apenas como dados (data-*),
 * nunca como código. Escuta na fase de captura para funcionar também dentro dos popups do Leaflet.
 */
const ACOES_UI = {
  "abrir-mapa": el => {
    if (ModalPredios.estaAberta()) ModalPredios.fechar();
    MapaTerritorios.abrirModalTerritorio(Number(el.dataset.num), el.dataset.idPredio || undefined);
  },
  "solicitar": el => App.acaoSolicitar(Number(el.dataset.num)),
  "devolver": el => App.acaoDevolver(Number(el.dataset.num)),
  "modal-solicitar": el => { MapaTerritorios.fecharModalTerritorio(); return App.acaoSolicitar(Number(el.dataset.num)); },
  "modal-devolver": el => { MapaTerritorios.fecharModalTerritorio(); return App.acaoDevolver(Number(el.dataset.num)); },
  "inativar-territorio": el => { MapaTerritorios.fecharModalTerritorio(); return App.acaoInativarTerritorio(Number(el.dataset.num)); },
  "reativar-territorio": el => { MapaTerritorios.fecharModalTerritorio(); return App.acaoReativarTerritorio(Number(el.dataset.num)); },
  "alternar-selecao": el => App.alternarSelecaoTerritorio(Number(el.dataset.num)),
  "filtrar-fila-predios": () => App.filtrarFilaComPredios(),
  "editar-usuario": el => App.preencherFormUsuario(Number(el.dataset.idx)),
  "admin-transferir": el => App.abrirTransferenciaAdmin(Number(el.dataset.num)),
  "filtrar-dirigente": el => App.filtrarDashboardPorDirigente(el.dataset.dirigente || ""),
  "alternar-predio": el => App.acaoAlternarPredioTrabalhado(el.dataset.idPredio, Number(el.dataset.num), el.dataset.trabalhado === "true"),
  "focar-predio": el => MapaTerritorios.focarPredioNoModal(el.dataset.idPredio),
  "mapa-aba": el => MapaTerritorios.definirAbaModal(el.dataset.aba),
  "predio-na-lista": el => MapaTerritorios.mostrarPredioNaLista(el.dataset.idPredio),
  "adicionar-aptos": el => App.acaoAdicionarApartamentos(el.dataset.idPredio, Number(el.dataset.num), el),
  "abrir-predios": el => ModalPredios.abrir(Number(el.dataset.num)),
  "alternar-apto": el => ModalPredios.alternarApto(el.dataset.idPredio, Number(el.dataset.num), el.dataset.apto),
  "predios-filtro": el => ModalPredios.definirFiltro(el.dataset.filtro),
  "ponto-visitado": el => App.acaoAlternarPontoVisitado(el.dataset.idPonto, Number(el.dataset.num), el.dataset.visitado === "true"),
  "importar-pontos-rurais": () => App.acaoImportarPontosRurais(),
  "predio-cadastro-editar": el => ModalPredios.abrirEdicaoCadastro(el.dataset.idPredio),
  "predio-cadastro-cancelar": () => ModalPredios.cancelarEdicaoCadastro(),
  "predio-cadastro-enviar": el => ModalPredios.enviarCadastro(el.dataset.idPredio, Number(el.dataset.num)),
  "revisao-decidir": el => App.acaoRevisarCadastroPredio(el.dataset.idRevisao, el.dataset.decisao),
  "predios-ver-mapa": el => { ModalPredios.fechar(); MapaTerritorios.abrirModalTerritorio(Number(el.dataset.num)); },
  "remover-apto": el => App.acaoRemoverApartamento(el.dataset.idPredio, Number(el.dataset.num), el.dataset.apto),
  "marcar-quadras": el => App.acaoMarcarQuadras(Number(el.dataset.num)),
  "quadras-editar": () => MapaTerritorios.iniciarEdicaoQuadras(),
  "quadras-cancelar": () => MapaTerritorios.cancelarEdicaoQuadras(),
  "quadras-limpar": () => MapaTerritorios.limparEdicaoQuadras(),
  "quadras-salvar": () => App.acaoSalvarQuadras(),
  "mapa-alternar-rurais": () => MapaTerritorios.alternarVistaRurais(),
  "cartao-abrir": () => { if (MapaTerritorios.territorioModalAtual) MapaTerritorios.abrirCartaoImpressao(MapaTerritorios.territorioModalAtual); },
  "cartao-compartilhar": () => { if (MapaTerritorios.territorioModalAtual) return App.acaoCompartilharCartao(MapaTerritorios.territorioModalAtual); },
  "cartao-imprimir": () => MapaTerritorios.imprimirCartao(),
  "cartao-fechar": () => MapaTerritorios.fecharCartaoImpressao()
};

document.addEventListener("click", (evento) => {
  const alvo = evento.target instanceof Element ? evento.target.closest("[data-acao]") : null;
  if (!alvo || alvo.disabled) return;
  const acao = ACOES_UI[alvo.dataset.acao];
  // Sem ação registrada (ex.: data-acao="bloco-aptos"): o clique segue o comportamento padrão,
  // sem subir para o data-acao de um elemento ancestral
  if (!acao) return;
  // Só o elemento mais interno com data-acao é executado (equivale ao antigo stopPropagation)
  evento.preventDefault();
  // Ação assíncrona ainda em andamento neste botão: ignora o clique repetido
  if (Utils.estaOcupado(alvo)) return;
  // Ações que devolvem Promise (salvar, solicitar, devolver...) ganham spinner até terminarem
  Utils.sinalizarOcupado(alvo, acao(alvo, evento));
}, true);

document.addEventListener("DOMContentLoaded", () => App.init());
