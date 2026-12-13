/**
 * Apoio aos testes do backend: emite ID Tokens no formato do Google (RS256) assinados por uma
 * chave de teste e simula as partes de Utilities/UrlFetchApp que a verificação local usa.
 * (Não é um arquivo de teste: o laço do CI roda só tests/*.test.js.)
 */
const crypto = require("crypto");

const comSinal = bytes => Array.from(bytes).map(b => (b > 127 ? b - 256 : b));
const b64url = obj => Buffer.from(typeof obj === "string" ? obj : JSON.stringify(obj)).toString("base64url");

function criarEmissorGoogle(opcoes = {}) {
  const kid = opcoes.kid || "chave-teste-1";
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: opcoes.bits || 2048 });
  const jwk = publicKey.export({ format: "jwk" });
  const jwks = { keys: [{ kty: "RSA", alg: "RS256", use: "sig", kid, n: jwk.n, e: jwk.e }] };

  /** Token assinado. cabecalho/chavePrivada permitem forjar variações nos testes. */
  function assinar(payload, extra = {}) {
    const cabecalho = Object.assign({ alg: "RS256", kid, typ: "JWT" }, extra.cabecalho || {});
    const entrada = b64url(cabecalho) + "." + b64url(payload);
    const assinatura = crypto.sign("sha256", Buffer.from(entrada), extra.chavePrivada || privateKey).toString("base64url");
    return entrada + "." + assinatura;
  }

  const utilities = {
    base64EncodeWebSafe: s => Buffer.from(s).toString("base64"),
    base64DecodeWebSafe: s => comSinal(Buffer.from(String(s), "base64url")),
    // Como no Apps Script (byte[] do Java): valores fora de -128..127 não são aceitos
    newBlob: bytes => {
      if (bytes.some(b => b > 127 || b < -128)) throw new Error("Cannot convert to byte");
      return { getDataAsString: () => Buffer.from(bytes.map(b => b & 255)).toString("utf8") };
    },
    computeDigest: (alg, texto) => comSinal(crypto.createHash("sha256").update(String(texto), "utf8").digest()),
    DigestAlgorithm: { SHA_256: "SHA_256" },
    Charset: { UTF_8: "UTF_8" },
    getUuid: () => crypto.randomUUID(),
    formatDate: () => "x"
  };

  const buscas = [];
  /** UrlFetchApp que serve as chaves públicas (e registra cada busca). */
  const urlFetchApp = {
    fetch: url => {
      buscas.push(url);
      if (/oauth2\/v3\/certs/.test(url)) {
        return { getResponseCode: () => 200, getContentText: () => JSON.stringify(jwks) };
      }
      return { getResponseCode: () => 400, getContentText: () => "{}" };
    }
  };

  return { kid, jwks, assinar, utilities, urlFetchApp, buscas, b64url };
}

module.exports = { criarEmissorGoogle };
