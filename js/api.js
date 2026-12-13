/**
 * Cliente HTTP da API do Google Apps Script com Controle de Sessão Efêmera (sessionStorage)
 * Segue a Camada 3 e 4 do Plano Técnico v2 (Sem credenciais fixas, sessões com expiração e POST text/plain para evitar bloqueio CORS do Apps Script).
 */
const ApiClient = {
  DEFAULT_API_URL: "https://script.google.com/macros/s/AKfycbwc4E6uP1hPc04h6rECqLgywaxD5KjG5VfhPaTf0d6Tp2_3l_FSaicv4O9Qs3QCad90Jw/exec",
  DEFAULT_GOOGLE_CLIENT_ID: "917012478113-2nq9p3io8j8cao95gscamjh0jqrp6u4p.apps.googleusercontent.com",

  getApiUrl() {
    return this.DEFAULT_API_URL;
  },

  getClientId() {
    return this.DEFAULT_GOOGLE_CLIENT_ID;
  },

  // Sessão armazenada apenas em sessionStorage (expira ao fechar o navegador ou pelo TTL do servidor)
  salvarSessao(sessionToken, usuario, expiraEm) {
    sessionStorage.setItem("AUTH_SESSION_TOKEN", sessionToken);
    sessionStorage.setItem("AUTH_USER", JSON.stringify(usuario));
    sessionStorage.setItem("AUTH_EXPIRES_AT", String(expiraEm || 0));
  },

  obterTokenSessao() {
    const token = sessionStorage.getItem("AUTH_SESSION_TOKEN");
    const expiraEm = Number(sessionStorage.getItem("AUTH_EXPIRES_AT") || 0);
    if (!token || (expiraEm && Date.now() > expiraEm)) {
      this.limparSessaoLocal();
      return null;
    }
    return token;
  },

  obterUsuarioSessao() {
    const raw = sessionStorage.getItem("AUTH_USER");
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch (e) {
      return null;
    }
  },

  limparSessaoLocal() {
    sessionStorage.removeItem("AUTH_SESSION_TOKEN");
    sessionStorage.removeItem("AUTH_USER");
    sessionStorage.removeItem("AUTH_EXPIRES_AT");
  },

  // Sessão fixa de 1 h no servidor. A renovação só acontece quando NECESSÁRIA:
  // o usuário está usando o app (há uma requisição saindo) e faltam menos de 10 min.
  JANELA_RENOVACAO_MS: 10 * 60 * 1000,
  _renovacaoEmAndamento: null,

  precisaRenovarSessao() {
    const expiraEm = Number(sessionStorage.getItem("AUTH_EXPIRES_AT") || 0);
    if (!expiraEm) return false;
    const restante = expiraEm - Date.now();
    return restante > 0 && restante < this.JANELA_RENOVACAO_MS;
  },

  async renovarSessaoSeNecessario() {
    if (!this.precisaRenovarSessao()) return;
    // Single-flight: várias requisições simultâneas compartilham a mesma renovação
    if (!this._renovacaoEmAndamento) {
      this._renovacaoEmAndamento = (async () => {
        const tokenRenovado = this.obterTokenSessao();
        try {
          const res = await this._enviar("auth/refresh", {}, tokenRenovado);
          // Só grava se a sessão que foi renovada ainda é a deste aparelho: depois de um logout
          // (ou do login de outra pessoa) a resposta atrasada é ignorada
          const mesmaSessao = tokenRenovado && sessionStorage.getItem("AUTH_SESSION_TOKEN") === tokenRenovado;
          if (mesmaSessao && res && res.sucesso && res.sessionToken) {
            sessionStorage.setItem("AUTH_SESSION_TOKEN", res.sessionToken);
            sessionStorage.setItem("AUTH_EXPIRES_AT", String(res.expiraEm || 0));
          }
        } catch (e) {
          // Falha de rede na renovação: segue com o token atual até ele expirar
        } finally {
          this._renovacaoEmAndamento = null;
        }
      })();
    }
    await this._renovacaoEmAndamento;
  },

  // Spec 09 / L5: sinal fraco não pode deixar uma chamada pendurada para sempre. Passado este
  // limite, a chamada é cancelada e sai como falha de rede (semRede), que a fila já trata.
  LIMITE_ESPERA_MS: 15000,

  /**
   * POST à API com limite de espera (AbortController). O limite cobre também a leitura da
   * resposta. Falha de comunicação, tempo esgotado ou resposta ilegível => erro semRede.
   */
  async _postar(corpo) {
    const controle = typeof AbortController === "function" ? new AbortController() : null;
    const temporizador = controle ? setTimeout(() => controle.abort(), this.LIMITE_ESPERA_MS) : null;
    try {
      let response;
      try {
        response = await fetch(this.getApiUrl(), {
          method: "POST",
          headers: {
            // Content-Type text/plain evita que o navegador falhe no OPTIONS preflight do Google Apps Script
            "Content-Type": "text/plain;charset=utf-8"
          },
          body: corpo,
          redirect: "follow",
          signal: controle ? controle.signal : undefined
        });
      } catch (e) {
        throw this.erroSemRede();
      }
      if (!response.ok) {
        throw this.erroSemRede(`Falha de comunicação HTTP (${response.status})`);
      }
      try {
        return await response.json();
      } catch (e) {
        throw this.erroSemRede("O servidor devolveu uma resposta inesperada. Tente novamente em instantes.");
      }
    } finally {
      if (temporizador) clearTimeout(temporizador);
    }
  },

  async _enviar(rota, payload, sessionToken) {
    return this._postar(JSON.stringify({ rota: rota, sessionToken: sessionToken, ...payload }));
  },

  erroSemRede(mensagem) {
    const erro = new Error(mensagem || "Sem conexão com o servidor. Verifique a internet e tente novamente.");
    erro.semRede = true;
    return erro;
  },

  /**
   * Sessão ausente, vencida ou recusada (401). semSessao: a fila guarda a escrita em vez de
   * descartá-la (spec 09 / L5: com o app aberto, a sessão vencida não tira o usuário da tela).
   */
  erroSemSessao(mensagem) {
    const erro = new Error(mensagem || "Sessão expirada. Faça login novamente.");
    erro.codigo = 401;
    erro.semSessao = true;
    return erro;
  },

  /**
   * Executa chamada autenticada para o Google Apps Script
   */
  async request(rota, payload = {}, exigirSessao = true) {
    if (!this.getApiUrl()) {
      throw new Error("Configure a URL do Aplicativo da Web (Google Apps Script) nas configurações de conexão.");
    }

    if (exigirSessao && !String(rota).startsWith("auth/")) {
      await this.renovarSessaoSeNecessario();
    }

    const sessionToken = this.obterTokenSessao();
    if (exigirSessao && !sessionToken) {
      // Sem rede não adianta mandar para o login: quem chamou decide (ex.: guardar na fila offline)
      if (navigator.onLine === false) throw this.erroSemRede();
      window.dispatchEvent(new CustomEvent("sessao-expirada"));
      throw this.erroSemSessao();
    }

    const corpo = JSON.stringify({
      rota: rota,
      sessionToken: sessionToken,
      ...payload
    });

    // Falhas de comunicação (sem rede, servidor fora do ar, tempo esgotado, resposta ilegível)
    // saem marcadas com semRede = true: são passageiras, diferentes de uma recusa do servidor
    // (erro com código).
    const data = await this._postar(corpo);

    if (!data.sucesso) {
      if (data.codigo === 401) {
        this.limparSessaoLocal();
        window.dispatchEvent(new CustomEvent("sessao-expirada"));
      }
      const err = data.codigo === 401 && exigirSessao
        ? this.erroSemSessao(data.erro || "Sessão expirada. Faça login novamente.")
        : new Error(data.erro || "Operação recusada pelo servidor.");
      err.codigo = data.codigo || 400;
      err.conflitos = data.conflitos || [];
      err.territorios = data.territorios || null;
      err.dados = data;
      throw err;
    }

    return data;
  }
};
