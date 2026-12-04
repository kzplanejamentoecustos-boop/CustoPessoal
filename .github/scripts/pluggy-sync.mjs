// Robô de sincronização Open Finance (Meu Pluggy → Firestore)
// Busca contas e transações no Pluggy e grava em
//   "Controle Financeiro Pessoal 01/{perfil}/banco/dados"  (campo json)
// O app FinControl lê esse documento e faz a importação (vínculo de contas, conciliação, saldos).
// ATENÇÃO: este repositório é público e os logs do GitHub Actions também.
// Nunca imprimir nomes, descrições, valores ou chaves — só contagens.

const env = k => { const v = (process.env[k] || "").trim(); if (!v) throw new Error(`Secret ${k} não configurado`); return v; };
const PLUGGY = process.env.PLUGGY_URL || "https://api.pluggy.ai";          // (URLs alternativas só para testes)
const IDT = process.env.IDT_URL || "https://identitytoolkit.googleapis.com";
const FS = process.env.FS_URL || "https://firestore.googleapis.com";
const FB_KEY = "AIzaSyCzG2KoldGv640TCyYLjNlqmhWTpIbMRL8";
const FB_PROJECT = "vitorcaselato-c8f1f";
const COL = "Controle Financeiro Pessoal 01";
const DAYS = parseInt(process.env.SYNC_DAYS || "120", 10);

const ymd = d => d.toISOString().slice(0, 10);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function http(method, url, { headers = {}, body } = {}) {
  for (let i = 0; i < 3; i++) {
    const r = await fetch(url, { method, headers: { "content-type": "application/json", ...headers }, body: body ? JSON.stringify(body) : undefined });
    if (r.status === 429 || r.status >= 500) { await sleep(2000 * (i + 1)); continue; }
    const txt = await r.text();
    let data; try { data = txt ? JSON.parse(txt) : {}; } catch { data = { raw: txt.slice(0, 200) }; }
    return { status: r.status, data };
  }
  return { status: 599, data: {} };
}

async function pluggyAuth() {
  const r = await http("POST", `${PLUGGY}/auth`, { body: { clientId: env("PLUGGY_CLIENT_ID"), clientSecret: env("PLUGGY_CLIENT_SECRET") } });
  if (r.status !== 200 || !r.data.apiKey) throw new Error(`Pluggy /auth falhou (HTTP ${r.status}) — confira PLUGGY_CLIENT_ID e PLUGGY_CLIENT_SECRET`);
  return r.data.apiKey;
}

async function listTransactions(H, accountId, from, to) {
  // A API já mudou de formato algumas vezes: tenta variações até uma responder 200.
  const why = [];
  const v1 = [
    `accountId=${accountId}&from=${from}&to=${to}&pageSize=500`,
    `accountId=${accountId}&from=${from}&pageSize=200`,
    `accountId=${accountId}&from=${from}`,
    `accountId=${accountId}`,
  ];
  for (const base of v1) {
    const out = [];
    let page = 1, ok = true;
    while (page <= 100) {
      const r = await http("GET", `${PLUGGY}/transactions?${base}&page=${page}`, { headers: H });
      if (r.status !== 200) { ok = false; why.push(`v1 ${r.status} ${r.data?.code || ""} ${String(r.data?.message || "").slice(0, 120)}`); break; }
      out.push(...(r.data.results || []));
      if (!r.data.totalPages || page >= r.data.totalPages) break;
      page++;
    }
    if (ok) return out.filter(t => !from || !t.date || t.date.slice(0, 10) >= from);
  }
  // v2 com cursor (next)
  for (const base of [`accountId=${accountId}&dateFrom=${from}&dateTo=${to}`, `accountId=${accountId}`]) {
    const out = [];
    let qs = base, guard = 0, ok = true;
    while (qs && guard++ < 100) {
      const r = await http("GET", `${PLUGGY}/v2/transactions?${qs}`, { headers: H });
      if (r.status !== 200) { ok = false; why.push(`v2 ${r.status} ${r.data?.code || ""} ${String(r.data?.message || "").slice(0, 120)}`); break; }
      out.push(...(r.data.results || []));
      const nx = r.data.next;
      qs = nx ? String(nx).replace(/^.*\?/, "") : "";
    }
    if (ok) return out.filter(t => !from || !t.date || t.date.slice(0, 10) >= from);
  }
  throw new Error(`transações: ${why[0] || "falhou"}`);
}

async function fbSignIn() {
  const r = await http("POST", `${IDT}/v1/accounts:signInWithPassword?key=${FB_KEY}`,
    { body: { email: env("FB_ROBO_EMAIL"), password: env("FB_ROBO_SENHA"), returnSecureToken: true } });
  if (r.status !== 200 || !r.data.idToken) throw new Error(`Login do robô no Firebase falhou (HTTP ${r.status}) — confira FB_ROBO_EMAIL e FB_ROBO_SENHA`);
  return { token: r.data.idToken, uid: r.data.localId };
}

async function main() {
  const perfil = (process.env.FIN_PERFIL || "").trim() || "Controle Pessoal set.26";
  const itemIds = env("PLUGGY_ITEM_IDS").split(/[\s,;]+/).filter(Boolean);
  const to = new Date(), from = new Date(Date.now() - DAYS * 864e5);
  const apiKey = await pluggyAuth();
  const H = { "X-API-KEY": apiKey };
  const items = [], accounts = [], transactions = [], errors = [];

  for (const itemId of itemIds) {
    const it = await http("GET", `${PLUGGY}/items/${itemId}`, { headers: H });
    if (it.status === 200) items.push({ id: itemId, status: it.data.status || null, executionStatus: it.data.executionStatus || null, lastUpdatedAt: it.data.lastUpdatedAt || null, connector: it.data.connector?.name || null });
    else { items.push({ id: itemId, status: `HTTP ${it.status}` }); }
    const ac = await http("GET", `${PLUGGY}/accounts?itemId=${itemId}`, { headers: H });
    if (ac.status !== 200) { errors.push(`contas do item ${itemIds.indexOf(itemId) + 1}: HTTP ${ac.status}`); continue; }
    for (const a of ac.data.results || []) {
      const cd = a.creditData || {};
      accounts.push({
        id: a.id, itemId, type: a.type || null, subtype: a.subtype || null,
        name: a.marketingName || a.name || "Conta", number: a.number ? String(a.number).slice(-4) : null,
        balance: typeof a.balance === "number" ? a.balance : null, currency: a.currencyCode || "BRL",
        bankName: it.data?.connector?.name || null,
        creditLimit: cd.creditLimit ?? null, availableCreditLimit: cd.availableCreditLimit ?? null,
        closeDate: cd.balanceCloseDate ? String(cd.balanceCloseDate).slice(0, 10) : null,
        dueDate: cd.balanceDueDate ? String(cd.balanceDueDate).slice(0, 10) : null,
      });
      try {
        const txs = await listTransactions(H, a.id, ymd(from), ymd(to));
        for (const t of txs) {
          const cm = t.creditCardMetadata || {};
          transactions.push({
            id: t.id, accountId: a.id, date: String(t.date || "").slice(0, 10),
            desc: (t.description || t.descriptionRaw || "").trim().slice(0, 120),
            amount: typeof t.amount === "number" ? t.amount : Number(t.amount) || 0,
            type: t.type || null, status: t.status || null, category: t.category || null,
            inst: cm.installmentNumber || null, instTotal: cm.totalInstallments || null,
            purchaseDate: cm.purchaseDate ? String(cm.purchaseDate).slice(0, 10) : null,
          });
        }
      } catch (e) { errors.push(`transações de uma conta: ${e.message}`); }
    }
  }

  const payload = { updatedAt: new Date().toISOString(), items, accounts, transactions, errors };
  const json = JSON.stringify(payload);
  if (json.length > 900000) throw new Error("Dados grandes demais para um documento — reduza SYNC_DAYS");

  const { token } = await fbSignIn();
  const path = [COL, perfil, "banco", "dados"].map(encodeURIComponent).join("/");
  const w = await http("PATCH", `${FS}/v1/projects/${FB_PROJECT}/databases/(default)/documents/${path}`,
    { headers: { Authorization: `Bearer ${token}` }, body: { fields: { json: { stringValue: json }, updatedAt: { stringValue: payload.updatedAt } } } });
  if (w.status !== 200) throw new Error(`Gravar no Firestore falhou (HTTP ${w.status}${w.data?.error?.status ? " " + w.data.error.status : ""}) — o ID do robô está na regra de segurança?`);

  console.log(`OK: ${items.length} conexão(ões), ${accounts.length} conta(s)/cartão(ões), ${transactions.length} transação(ões) dos últimos ${DAYS} dias, ${errors.length} aviso(s).`);
  for (const e of errors) console.log("Aviso:", e);
  items.forEach((it, i) => console.log(`Conexão ${i + 1}: status ${it.status || "?"}${it.executionStatus ? " / " + it.executionStatus : ""}, atualizada em ${it.lastUpdatedAt || "?"}`));
}

main().catch(e => { console.error("ERRO:", e.message); process.exit(1); });
