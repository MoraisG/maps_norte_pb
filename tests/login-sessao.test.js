const fs=require("fs"),vm=require("vm"),assert=require("assert");
const { criarEmissorGoogle } = require("./apoio-google-jwt");
const src=fs.readFileSync(process.argv[2] || require("path").join(__dirname, "..", "backend", "Code.gs"),"utf8");
let agora=Date.parse("2026-11-11T12:00:00Z"); const RealDate=Date;
class FakeDate extends RealDate{constructor(...a){a.length?super(...a):super(agora);} static now(){return agora;}}
function mkSheet(name,rows){return {name,rows,getName(){return name},appendRow(r){this.rows.push(r.map(v=>typeof v==="string"&&v.startsWith("'")?v.slice(1):v));},
 getDataRange(){const s=this;return{getValues:()=>s.rows.map(r=>r.slice())}},
 getRange(row,col,nr,nc){const s=this;return{setValue(v){s.rows[row-1][col-1]=v},setValues(m){m.forEach((r,i)=>r.forEach((v,j)=>s.rows[row-1+i][col-1+j]=v))}}},
 getLastRow(){return this.rows.length}};}

const AUD="917012478113-2nq9p3io8j8cao95gscamjh0jqrp6u4p.apps.googleusercontent.com";
const google=criarEmissorGoogle();

/** Monta um backend isolado. semBigInt: simula ambiente sem BigInt (caminho antigo via tokeninfo). */
function montar(opcoes={}){
  const cache={}, props={};
  const sheets={Usuarios:mkSheet("Usuarios",[["Id","Nome","Email","Perfil","Status"],["USR-001","Admin","admin@x.com","ADMIN","ATIVO"],["USR-002","Pub","pub@x.com","PUBLICADOR","ATIVO"],["USR-003","Sup","sup@x.com","SUPERVISOR","ATIVO"]]),Auditoria:mkSheet("Auditoria",[["h"]])};
  const amb={cache,props,sheets,tokenInfo:{},buscas:[]};
  const ctx={Date:FakeDate,JSON,Math,Number,String,Set,Object,Array,RegExp,Error,Buffer,console,
   PropertiesService:{getScriptProperties:()=>({getProperty:k=>props[k]||null,setProperty:(k,v)=>{props[k]=v;}})},
   CacheService:{getScriptCache:()=>({get:k=>{const e=cache[k];return e&&e.exp>agora?e.v:null},put:(k,v,t)=>{cache[k]={v,exp:agora+t*1000}},remove:k=>delete cache[k]})},
   Utilities:google.utilities,
   LockService:{getScriptLock:()=>({waitLock(){},tryLock(){return true},releaseLock(){}})},
   SpreadsheetApp:{getActiveSpreadsheet:()=>({getSheetByName:n=>sheets[n]||null,insertSheet:n=>(sheets[n]=mkSheet(n,[]))}),flush(){}},
   UrlFetchApp:{fetch:(url,o)=>{amb.buscas.push(url);
     if(opcoes.jwksFora&&/certs/.test(url)) return {getResponseCode:()=>500,getContentText:()=>""};
     if(/tokeninfo/.test(url)) return {getResponseCode:()=>200,getContentText:()=>JSON.stringify(amb.tokenInfo)};
     return google.urlFetchApp.fetch(url,o);}},
   ContentService:{createTextOutput:t=>({t,setMimeType(){return this}}),MimeType:{JSON:1}},
   Session:{getScriptTimeZone:()=>"America/Sao_Paulo",getEffectiveUser:()=>({getEmail:()=>"admin@x.com"})},Logger:{log(){}},MailApp:{},DriveApp:{}};
  if(opcoes.semBigInt) ctx.BigInt=undefined;
  vm.createContext(ctx); vm.runInContext(src,ctx);
  amb.ctx=ctx;
  amb.call=(body)=>JSON.parse(ctx.doPost({postData:{contents:JSON.stringify(body)}}).t);
  amb.contadorGlobal=()=>Object.keys(cache).filter(k=>k.startsWith("RL_LOGIN_GLOBAL_")).reduce((s,k)=>s+Number(cache[k].v),0);
  return amb;
}

const claims=(email,extra={})=>Object.assign({email,email_verified:true,aud:AUD,iss:"https://accounts.google.com",exp:Math.floor(agora/1000)+3600,iat:Math.floor(agora/1000),name:"=HACK()"},extra);
const login=(amb,email,extra,assinatura)=>amb.call({rota:"auth/login",idToken:google.assinar(claims(email,extra),assinatura)});

let a=montar();
// 1) Estranho com token legítimo: 4 falhas = 403 normal; 5a = blacklist
for(let i=1;i<=5;i++){const r=login(a,"evil@x.com"); assert.strictEqual(r.codigo,403); if(i<5) assert.ok(!/bloqueado/i.test(r.erro)); else assert.ok(/bloqueado/i.test(r.erro),"5a deve bloquear");}
assert.strictEqual(a.sheets.Blacklist.rows.length,2); assert.strictEqual(a.sheets.Blacklist.rows[1][0],"evil@x.com");
// mesmo cadastrado depois -> continua bloqueado até admin salvar via painel
assert.ok(/bloqueado/i.test(login(a,"evil@x.com").erro));

// 2) F3: token de OUTRA aplicação (aud divergente) com o e-mail de um membro NÃO conta como falha
//    desse e-mail: um terceiro não consegue colocar a vítima na Blacklist
for(let i=1;i<=8;i++){const r=login(a,"pub@x.com",{aud:"outro-app"}); assert.strictEqual(r.codigo,401); assert.ok(!/bloqueado/i.test(r.erro));}
// emissor divergente também é recusa anônima
for(let i=1;i<=6;i++){const r=login(a,"pub@x.com",{iss:"https://evil.example"}); assert.strictEqual(r.codigo,401);}
assert.strictEqual(a.sheets.Blacklist.rows.length,2,"nenhuma linha nova na Blacklist");
assert.ok(login(a,"pub@x.com").sucesso,"a vítima continua entrando");

// 3) F1: tokens forjados são recusados sem UrlFetch e sem gastar o teto global de logins
a=montar();
assert.ok(login(a,"pub@x.com").sucesso); // aquece o cache das chaves (1 busca)
const buscasAntes=a.buscas.length, globalAntes=a.contadorGlobal();
const forjados=[
  "a.b.c", "aaa.bbb.ccc",
  google.b64url({alg:"RS256",kid:google.kid})+"."+google.b64url(claims("pub@x.com"))+".AAAA",            // assinatura curta
  google.assinar(claims("pub@x.com"),{chavePrivada:require("crypto").generateKeyPairSync("rsa",{modulusLength:2048}).privateKey}), // chave errada
  google.assinar(claims("pub@x.com"),{cabecalho:{alg:"none"}}),
  google.assinar(claims("pub@x.com"),{cabecalho:{alg:"HS256"}}),
];
// payload trocado depois de assinado
const legit=google.assinar(claims("sup@x.com")).split(".");
forjados.push(legit[0]+"."+google.b64url(claims("admin@x.com"))+"."+legit[2]);
for(let rodada=0;rodada<20;rodada++) for(const t of forjados){const r=a.call({rota:"auth/login",idToken:t}); assert.strictEqual(r.codigo,401,t.slice(0,40)+" => "+JSON.stringify(r));}
assert.strictEqual(a.buscas.length,buscasAntes,"token forjado não gasta UrlFetch");
assert.strictEqual(a.contadorGlobal(),globalAntes,"token forjado não ocupa o teto global");
assert.ok(login(a,"pub@x.com").sucesso,"login legítimo continua funcionando depois do ataque");
assert.ok(!a.buscas.some(u=>/tokeninfo/.test(u)),"o tokeninfo não é mais chamado");
// kid desconhecido: no máximo uma nova busca das chaves a cada 5 min
for(let i=0;i<5;i++) assert.strictEqual(a.call({rota:"auth/login",idToken:google.assinar(claims("pub@x.com"),{cabecalho:{kid:"recente-"+i}})}).codigo,401);
assert.strictEqual(a.buscas.length,buscasAntes,"logo após a primeira busca, kid inventado não busca de novo");
agora+=6*60*1000;
const antesKid=a.buscas.length;
for(let i=0;i<10;i++) assert.strictEqual(a.call({rota:"auth/login",idToken:google.assinar(claims("pub@x.com"),{cabecalho:{kid:"kid-"+i}})}).codigo,401);
assert.strictEqual(a.buscas.length-antesKid,1,"kid inventado não força várias buscas");
// cache das chaves perdido dentro da janela: usa a reserva das propriedades, sem nova busca
delete a.cache.GOOGLE_JWKS_V1;
assert.ok(login(a,"pub@x.com").sucesso,"reserva das chaves");
assert.strictEqual(a.buscas.length-antesKid,1);
// chaves indisponíveis no Google (sem cache e sem reserva) -> 503
const fora=montar({jwksFora:true});
assert.strictEqual(login(fora,"pub@x.com").codigo,503);
// token expirado não conta como falha
for(let i=0;i<6;i++) assert.strictEqual(login(a,"pub@x.com",{exp:Math.floor(agora/1000)-10}).codigo,401);
assert.ok(!a.sheets.Blacklist || a.sheets.Blacklist.rows.length<=1);
// e-mail não verificado conta como falha (token é desta aplicação)
const r5=login(a,"novo@x.com",{email_verified:false}); assert.strictEqual(r5.codigo,401); assert.ok(/não está verificado/.test(r5.erro));

// 4) Login válido do publicador, sessão e renovação
a=montar();
let r=login(a,"pub@x.com"); assert.ok(r.sucesso,JSON.stringify(r)); let s=r.sessionToken;
assert.ok(!("linhaPlanilha" in r.usuario));
// refresh cedo -> não renova
agora+=30*60*1000; r=a.call({rota:"auth/refresh",sessionToken:s}); assert.ok(r.sucesso&&r.renovada===false);
// refresh nos últimos 15 min -> token novo; antigo vale 60s
agora+=20*60*1000; r=a.call({rota:"auth/refresh",sessionToken:s}); assert.ok(r.sucesso&&r.renovada,JSON.stringify(r)); const s2=r.sessionToken; assert.notStrictEqual(s2,s);
assert.ok(a.call({rota:"auth/me",sessionToken:s}).sucesso,"antigo em graça");
assert.strictEqual(a.call({rota:"auth/refresh",sessionToken:s}).codigo,401,"não bifurca");
agora+=61*1000; assert.strictEqual(a.call({rota:"auth/me",sessionToken:s}).codigo,401,"antigo expirou");
assert.ok(a.call({rota:"auth/me",sessionToken:s2}).sucesso);
// sessão nova expira em 1h sem refresh
agora+=61*60*1000; assert.strictEqual(a.call({rota:"auth/me",sessionToken:s2}).codigo,401);

// 5) F5: logout feito com o token antigo (renovação ainda em voo no aparelho) revoga também o novo
r=login(a,"pub@x.com"); const t1=r.sessionToken;
agora+=50*60*1000;
r=a.call({rota:"auth/refresh",sessionToken:t1}); assert.ok(r.renovada); const t2=r.sessionToken;
assert.ok(a.call({rota:"auth/logout",sessionToken:t1}).sucesso);
assert.strictEqual(a.call({rota:"auth/me",sessionToken:t2}).codigo,401,"token renovado também foi revogado");
assert.strictEqual(a.call({rota:"auth/me",sessionToken:t1}).codigo,401);
// logout com o token novo continua funcionando normalmente
r=login(a,"pub@x.com"); const t3=r.sessionToken;
assert.ok(a.call({rota:"auth/logout",sessionToken:t3}).sucesso);
assert.strictEqual(a.call({rota:"auth/me",sessionToken:t3}).codigo,401);

// 6) admin cadastra evil -> libera blacklist
a=montar();
for(let i=1;i<=5;i++) login(a,"evil@x.com");
const sa=login(a,"admin@x.com").sessionToken;
r=a.call({rota:"admin/usuarios/salvar",sessionToken:sa,dadosUsuario:{nome:"Novo Irmão",email:"evil@x.com",perfil:"PUBLICADOR",status:"ATIVO"}}); assert.ok(r.sucesso,JSON.stringify(r));
assert.strictEqual(a.sheets.Blacklist.rows[1][5],"LIBERADO");
assert.ok(login(a,"evil@x.com").sucesso,"liberado consegue entrar");

// nome acentuado no token (bytes acima de 127 no payload)
assert.ok(login(a,"pub@x.com",{name:"João Ñuñez"}).sucesso,"token com nome acentuado");

// 7) GET bloqueado
assert.strictEqual(JSON.parse(a.ctx.doGet({parameter:{rota:"auth/me"}}).t).codigo,405);

// 8) Sem BigInt (não esperado no V8): continua validando pelo tokeninfo, como antes
const legado=montar({semBigInt:true});
legado.tokenInfo={email:"pub@x.com",email_verified:"true",aud:AUD,iss:"https://accounts.google.com",exp:String(Math.floor(agora/1000)+3600),name:"Pub"};
assert.ok(legado.call({rota:"auth/login",idToken:"aaa.bbb.ccc"}).sucesso,"caminho legado");
assert.ok(legado.buscas.some(u=>/tokeninfo/.test(u)));
legado.tokenInfo=Object.assign({},legado.tokenInfo,{aud:"outro"});
for(let i=0;i<6;i++) assert.strictEqual(legado.call({rota:"auth/login",idToken:"aaa.bbb.ccc"}).codigo,401);
assert.ok(!legado.sheets.Blacklist || legado.sheets.Blacklist.rows.length<=1,"aud divergente não bloqueia no caminho legado");

console.log("TODOS OS TESTES DE LOGIN/SESSÃO PASSARAM");
