/**
 * Página pública do cartão (cartao.html#c=<token>): quem recebe o link vê o cartão sem login.
 * O token é gerado no app (territorios/compartilhar) e conferido pelo backend (publico/cartao),
 * que devolve só o necessário: limite, vizinhos e prédios (nome e endereço). Fundo: "Ruas".
 * O desenho reaproveita o cartão de impressão de js/map.js (MapaTerritorios.abrirCartaoImpressao),
 * que lê os polígonos de App.territorios — aqui um objeto mínimo montado com a resposta.
 */
var App = { territorios: [], pode: function () { return false; } };

const CartaoPublico = {
  lerToken() {
    const m = /^#c=([0-9]{1,4}\.[0-9a-z]{1,10}\.[A-Za-z0-9_-]{22})$/.exec(location.hash || "");
    return m ? m[1] : "";
  },

  mostrarAviso(texto) {
    document.getElementById("cartao-publico-msg").textContent = texto;
    document.getElementById("cartao-publico-aviso").classList.remove("hidden");
  },

  async iniciar() {
    document.getElementById("btn-cartao-imprimir").addEventListener("click", () => window.print());

    const token = this.lerToken();
    if (!token) {
      this.mostrarAviso("Link incompleto. Confira se o endereço foi copiado inteiro.");
      return;
    }

    let resposta;
    try {
      resposta = await ApiClient._postar(JSON.stringify({ rota: "publico/cartao", token: token }));
    } catch (e) {
      this.mostrarAviso("Sem conexão com o servidor. Verifique a internet e recarregue a página.");
      return;
    }
    if (!resposta || !resposta.sucesso || !resposta.cartao) {
      this.mostrarAviso((resposta && resposta.erro) || "Não foi possível abrir este cartão.");
      return;
    }

    const cartao = resposta.cartao;
    const vizinhos = Array.isArray(resposta.vizinhos) ? resposta.vizinhos : [];
    App.territorios = [cartao].concat(vizinhos.map(v => ({ numero: v.numero, wkt: v.wkt, tipo: "" })));

    const expiraEm = parseInt(token.split(".")[1], 36) * 1000;
    document.getElementById("cartao-publico-validade").textContent =
      `Cartão compartilhado — somente leitura. Link válido até ${new Date(expiraEm).toLocaleDateString("pt-BR")}.`;
    document.title = `Território ${cartao.numero} — Congregação Norte`;

    document.getElementById("cartao-publico-aviso").classList.add("hidden");
    MapaTerritorios.abrirCartaoImpressao(cartao.numero, { linkQr: location.href, textoQr: "Abrir este cartão" });
  }
};

document.addEventListener("DOMContentLoaded", () => CartaoPublico.iniciar());
// Outro link colado na mesma aba (só o #hash muda): abre o cartão novo
window.addEventListener("hashchange", () => location.reload());
