// Robô dos avisos: manda ao celular as contas que vencem amanhã ou hoje.
// Lê só "FinControl Usuarios/{uid}/avisos" (lista curta que o app grava), nunca os lançamentos.
// ATENÇÃO: este repositório é público e os logs também. Nunca imprimir nomes, valores, endereços ou chaves.
const VAPID_PUB = "BHLJa-oG4fT4e08_jEspquo5eHj9vCUkBiaCNlaUQDkhM44y9i7axTxLwt3-bbEp4qNbaAVWDg6wpVus_rHdUYY";
import { createCipheriv, createECDH, createPrivateKey, hkdfSync, randomBytes, sign } from "node:crypto";
import { pathToFileURL } from "node:url";

const env = k => { const v = (process.env[k] || "").trim(); if (!v) throw new Error(`Secret ${k} não configurado`); return v; };
const FB_KEY = "AIzaSyCzG2KoldGv640TCyYLjNlqmhWTpIbMRL8";
const DOCS = "https://firestore.googleapis.com/v1/projects/vitorcaselato-c8f1f/databases/(default)/documents";
const SITE = "https://kzplanejamentoecustos-boop.github.io/CustoPessoal/";
// só envia para os serviços oficiais de notificação (Apple, Google, Mozilla, Microsoft)
const PUSH_OK = /^https:\/\/(web\.push\.apple\.com|fcm\.googleapis\.com|[\w.-]+\.push\.services\.mozilla\.com|[\w.-]+\.notify\.windows\.com)\//;
const b64 = b => Buffer.from(b).toString("base64url"), un64 = s => Buffer.from(s, "base64url");

// Criptografia do aviso (RFC 8291): só o aparelho consegue ler
export function cifra(texto, p256dh, auth, salt = randomBytes(16), priv) {
  const ec = createECDH("prime256v1");
  if (priv) ec.setPrivateKey(priv); else ec.generateKeys();
  const pub = ec.getPublicKey(), ua = un64(p256dh);
  const ikm = hkdfSync("sha256", ec.computeSecret(ua), un64(auth), Buffer.concat([Buffer.from("WebPush: info\0"), ua, pub]), 32);
  const cek = hkdfSync("sha256", ikm, salt, "Content-Encoding: aes128gcm\0", 16);
  const nonce = hkdfSync("sha256", ikm, salt, "Content-Encoding: nonce\0", 12);
  const c = createCipheriv("aes-128-gcm", Buffer.from(cek), Buffer.from(nonce));
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([pub.length]), pub, c.update(Buffer.concat([Buffer.from(texto), Buffer.from([2])])), c.final(), c.getAuthTag()]);
}

// Assinatura que prova que o aviso saiu deste robô (VAPID)
export function assina(endpoint, d) {
  const p = un64(VAPID_PUB), key = createPrivateKey({ format: "jwk", key: { kty: "EC", crv: "P-256", d, x: b64(p.subarray(1, 33)), y: b64(p.subarray(33)) } });
  const corpo = b64(JSON.stringify({ typ: "JWT", alg: "ES256" })) + "." + b64(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 43200, sub: SITE }));
  return `vapid t=${corpo}.${b64(sign("sha256", Buffer.from(corpo), { key, dsaEncoding: "ieee-p1363" }))}, k=${VAPID_PUB}`;
}

const reais = v => "R$ " + v.toFixed(2).replace(".", ",").replace(/\B(?=(\d{3})+(?!\d))/g, ".");
export function monta(contas, hoje) {
  const am = new Date(hoje + "T12:00:00Z"); am.setUTCDate(am.getUTCDate() + 1);
  const amanha = am.toISOString().slice(0, 10), H = contas.filter(c => c.d === hoje), A = contas.filter(c => c.d === amanha), n = H.length + A.length;
  if (!n) return null;
  const linhas = [...H.map(c => ["Vence hoje", c]), ...A.map(c => ["Vence amanhã", c])];
  const texto = linhas.slice(0, 4).map(([q, c]) => `${q}: ${c.n}, ${reais(+c.v || 0)}`).join("\n") + (n > 4 ? `\ne mais ${n - 4}` : "");
  return { titulo: n === 1 ? "Conta a pagar" : `${n} contas a pagar`, texto, tag: "contas-" + hoje };
}

async function http(url, o = {}) {
  for (let i = 0; i < 3; i++) {
    try { const r = await fetch(url, { ...o, signal: AbortSignal.timeout(20000) }); if (r.status !== 429 && r.status < 500) return r; } catch {}
    await new Promise(r => setTimeout(r, 1500 * (i + 1)));
  }
  return { status: 599, json: async () => ({}) };
}

export async function main(agora = new Date()) {
  const teste = process.env.TESTE === "true";
  const [dia, hora] = agora.toLocaleString("sv-SE", { timeZone: "America/Sao_Paulo" }).split(" ");
  if (!teste && (+hora.slice(0, 2) < 7 || +hora.slice(0, 2) > 21)) return console.log("Fora do horário de avisos.");
  const chave = env("VAPID_PRIVADA"), uids = env("AVISOS_UID").split(/[\s,;]+/).filter(Boolean);
  const l = await http(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${FB_KEY}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: env("FB_ROBO_EMAIL"), password: env("FB_ROBO_SENHA"), returnSecureToken: true }) });
  const token = (await l.json()).idToken;
  if (!token) throw new Error(`Login do robô no Firebase falhou (HTTP ${l.status})`);
  const H = { Authorization: `Bearer ${token}`, "content-type": "application/json" };
  let falhas = 0;
  for (const [i, uid] of uids.entries()) {
    const base = `${DOCS}/${encodeURIComponent("FinControl Usuarios")}/${encodeURIComponent(uid)}/avisos`;
    const r = await http(`${base}?pageSize=50`, { headers: H });
    if (r.status !== 200) { falhas++; console.error(`Pessoa ${i + 1}: leitura negada (HTTP ${r.status}). Confira a regra do Firebase e o AVISOS_UID.`); continue; }
    const docs = Object.fromEntries(((await r.json()).documents || []).map(d => [d.name.split("/").pop(), d.fields || {}]));
    const le = f => { try { return JSON.parse(f?.json?.stringValue || "null"); } catch { return null; } };
    const aparelhos = Object.entries(docs).filter(([k]) => k.startsWith("ap-")).map(([, f]) => le(f)).filter(s => s?.keys?.p256dh && s.keys.auth && PUSH_OK.test(s.endpoint || ""));
    if (!teste && docs.enviado?.dia?.stringValue === dia) { console.log(`Pessoa ${i + 1}: aviso de hoje já enviado.`); continue; }
    const msg = teste ? { titulo: "Teste do FinControl", texto: "Os avisos de contas estão funcionando.", tag: "teste" } : monta(le(docs.contas) || [], dia);
    if (!msg) { console.log(`Pessoa ${i + 1}: nada vence hoje nem amanhã.`); continue; }
    let ok = 0;
    for (const s of aparelhos) {
      const e = await http(s.endpoint, { method: "POST", headers: { TTL: "43200", Urgency: "high", "Content-Encoding": "aes128gcm", "content-type": "application/octet-stream", Authorization: assina(s.endpoint, chave) }, body: cifra(JSON.stringify(msg), s.keys.p256dh, s.keys.auth) });
      if (e.status >= 200 && e.status < 300) ok++; else console.log(`Pessoa ${i + 1}: um aparelho recusou (HTTP ${e.status}).`);
    }
    console.log(`Pessoa ${i + 1}: enviado para ${ok} de ${aparelhos.length} aparelho(s).`);
    if (!ok) { falhas++; continue; }
    if (!teste) {
      const w = await http(`${base}/enviado`, { method: "PATCH", headers: H, body: JSON.stringify({ fields: { dia: { stringValue: dia } } }) });
      if (w.status !== 200) { falhas++; console.error(`Não consegui marcar o envio (HTTP ${w.status}); o aviso pode se repetir hoje.`); }
    }
  }
  if (falhas) throw new Error(`${falhas} falha(s) no envio`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(e => { console.error("ERRO:", e.message); process.exit(1); });
