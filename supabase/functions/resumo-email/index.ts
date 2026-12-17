// Resumo de entradas e gastos por e-mail (Brevo, plano grátis: 300 e-mails/dia).
// Dois usos:
//  1) Automático aos sábados: o pg_cron chama com o cabeçalho x-cron-secret e {"modo":"semanal"}.
//     Cartões: a fatura aberta de cada um (e a anterior, se fechou nesta semana, com o subtotal dela).
//     Pix, débito, boleto e entradas: do dia 1 do mês até hoje. Só envia se estiver ligado nos Ajustes.
//  {"so_texto":true} devolve o texto (para o WhatsApp) sem enviar e-mail.
//  2) Manual: o app chama com o login do usuário e {"modo":"manual","de":"AAAA-MM-DD","ate":"AAAA-MM-DD"}.
// Segredos (Supabase > Edge Functions > Secrets): BREVO_API_KEY e MAIL_FROM.
// O segredo do agendamento fica na tabela app_secrets (RLS sem políticas: só o banco e a função leem).
import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
};
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...cors, "Content-Type": "application/json" } });

const brl = (v: number) => (v < 0 ? "-" : "") + "R$ " + Math.abs(v).toFixed(2).replace(".", ",").replace(/\B(?=(\d{3})+(?!\d))/g, ".");
const dBR = (d: string) => d.split("-").reverse().join("/");
const esc = (s: string) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
const addM = (date: string, k: number) => {
  const [y, m, d] = date.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1 + k, 1));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, "0")}-${String(Math.min(d, last)).padStart(2, "0")}`;
};
const hojeBR = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);

type Linha = { data: string; nome: string; valor: number; parc?: boolean; antiga?: boolean; compra?: string };
const ym = (d: string) => d.slice(0, 7);
const addYM = (m: string, k: number) => addM(m + "-01", k).slice(0, 7);
const p2 = (n: number) => String(n).padStart(2, "0");
const closeDay = (c: any, cm: string) => (c.ov && c.ov[cm] && c.ov[cm].c) || c.close || 1;
const dueDay = (c: any, cm: string) => (c.ov && c.ov[cm] && c.ov[cm].d) || c.due || 10;
const billOf = (c: any, date: string) => (+date.slice(8, 10) >= closeDay(c, ym(date)) ? addYM(ym(date), 1) : ym(date));
const closeDate = (c: any, cm: string) => `${cm}-${p2(closeDay(c, cm))}`;
const dueDate = (c: any, cm: string) => { const cd = closeDay(c, cm), dd = dueDay(c, cm); return `${dd <= cd ? addYM(cm, 1) : cm}-${p2(dd)}`; };
const minusDays = (d: string, n: number) => new Date(Date.parse(d + "T12:00:00Z") - n * 864e5).toISOString().slice(0, 10);

type Fatura = { card: any; cm: string; itens: Linha[] };

// cartão: cada compra (e cada parcela) vai para a fatura dela; o resto (pix, débito, boleto...) vai por data
function montar(txs: any[], cards: Record<string, any>) {
  const fat: Record<string, Fatura> = {}, outros: Linha[] = [], entradas: Linha[] = [];
  for (const t of txs) {
    if (!t || t.type === "xfer" || t.linkedTo || !t.date) continue;
    if (t.type === "in") { entradas.push({ data: t.date, nome: t.desc || "Entrada", valor: +t.amount || 0 }); continue; }
    const pays = Array.isArray(t.pays) && t.pays.length ? t.pays : [{ amount: t.amount, n: 1 }];
    for (const p of pays) {
      const n = Math.max(1, +p.n || 1), k0 = t.parc?.k ? t.parc.k - 1 : 0, nt = t.parc?.n || n;
      const c = p.method === "credito" && p.card ? cards[p.card] : null;
      for (let k = 0; k < n; k++) {
        const v = Math.round((Array.isArray(p.parts) && p.parts.length === n ? +p.parts[k] : (+p.amount || 0) / n) * 100) / 100;
        const idx = k0 + k + 1, compra = ym(addM(t.date, -k0)); // mês em que a compra foi feita (parcela 1)
        const nome = (t.desc || "Gasto") + (nt > 1 ? ` · parcela ${idx}/${nt}` + (idx > 1 ? ` · compra de ${compra.slice(5)}/${compra.slice(0, 4)}` : "") : "");
        const dp = String(t.desc || "").match(/parcela\s*(\d+)\s*\/\s*(\d+)/i); // parcela avulsa importada, ex.: "(parcela 12/12)"
        const extra = { parc: nt > 1 || !!dp, antiga: (nt > 1 && idx > 1) || (!!dp && +dp[1] > 1), compra };
        if (c) {
          const cm = p.bill ? addYM(p.bill, k) : addYM(billOf(c, t.date), k);
          const key = c.id + "|" + cm;
          (fat[key] = fat[key] || { card: c, cm, itens: [] }).itens.push({ data: k ? addM(t.date, k) : t.date, nome, valor: v, ...extra });
        } else outros.push({ data: k ? addM(t.date, k) : t.date, nome, valor: v, ...extra });
      }
    }
  }
  const so = (a: Linha, b: Linha) => a.data.localeCompare(b.data);
  Object.values(fat).forEach((f) => f.itens.sort(so)); outros.sort(so); entradas.sort(so);
  return { fat, outros, entradas };
}

// escolhe o que entra no resumo
function selecionar(m: ReturnType<typeof montar>, cards: Record<string, any>, de: string, ate: string, semanal: boolean) {
  const dentro = (d: string) => d >= de && d <= ate;
  let faturas: (Fatura & { status: string })[] = [];
  if (semanal) {
    // fatura aberta de cada cartão + a anterior, se fechou nesta semana (fica com o subtotal dela)
    for (const c of Object.values(cards)) {
      const aberta = billOf(c, ate), ant = addYM(aberta, -1);
      if (closeDate(c, ant) >= minusDays(ate, 7)) { const f = m.fat[c.id + "|" + ant]; if (f) faturas.push({ ...f, status: "fechou" }); }
      const f = m.fat[c.id + "|" + aberta]; if (f) faturas.push({ ...f, itens: f.itens.filter((x) => x.data <= ate || x.parc), status: "aberta" });
    }
  } else {
    // faturas inteiras: as que fecharam dentro do período e a que está aberta no último dia
    for (const f of Object.values(m.fat)) {
      const fc = closeDate(f.card, f.cm), aberta = billOf(f.card, ate);
      if (fc >= de && fc <= ate) faturas.push({ ...f, status: "fechou" });
      else if (f.cm === aberta) faturas.push({ ...f, itens: f.itens.filter((x) => x.data <= ate || x.parc), status: "aberta" });
    }
  }
  faturas = faturas.sort((a, b) => (a.card.name || "").localeCompare(b.card.name || "") || a.cm.localeCompare(b.cm));
  return { faturas, outros: m.outros.filter((x) => dentro(x.data)), entradas: m.entradas.filter((x) => dentro(x.data)) };
}

const soma = (L: Linha[]) => L.reduce((a, x) => a + x.valor, 0);
const tituloFat = (f: Fatura & { status: string }) =>
  `Fatura ${f.card.name || "cartão"} · ${f.status === "fechou" ? "fechou em" : "fecha em"} ${dBR(closeDate(f.card, f.cm))} · vence ${dBR(dueDate(f.card, f.cm))}`;

function tabela(titulo: string, col2: string, L: Linha[], cor: string, rodape?: string) {
  const tot = soma(L);
  const td = "padding:6px 8px;border-bottom:1px solid #e5e7eb;font-size:14px";
  return `<h2 style="font-size:17px;margin:24px 0 8px;color:${cor}">${esc(titulo)}</h2>
  <table style="border-collapse:collapse;width:100%;max-width:640px">
  <thead><tr style="background:#f3f4f6"><th style="${td};text-align:left">Data</th><th style="${td};text-align:left">${col2}</th><th style="${td};text-align:right">Valor</th></tr></thead>
  <tbody>${L.length ? L.map((x) => `<tr><td style="${td};white-space:nowrap">${dBR(x.data)}</td><td style="${td}">${esc(x.nome)}</td><td style="${td};text-align:right;white-space:nowrap">${brl(x.valor)}</td></tr>`).join("") : `<tr><td colspan="3" style="${td};color:#6b7280">Nada no período.</td></tr>`}</tbody>
  <tfoot>${rodape ? `<tr><td colspan="3" style="${td};color:#6b7280">${rodape}</td></tr>` : ""}<tr><td colspan="2" style="${td};font-weight:bold">Subtotal</td><td style="${td};text-align:right;font-weight:bold;white-space:nowrap">${brl(tot)}</td></tr></tfoot></table>`;
}
const partes = (L: Linha[]) => { const p = soma(L.filter((x) => x.parc)); return p ? `à vista ${brl(soma(L) - p)} · parcelas ${brl(p)}` : ""; };

function gerar(sel: ReturnType<typeof selecionar>, periodo: string, semanal: boolean) {
  const tg = sel.faturas.reduce((a, f) => a + soma(f.itens), 0) + soma(sel.outros), te = soma(sel.entradas);
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;color:#111827">
    <h1 style="font-size:20px;margin:0 0 4px">Finanças da casa · ${semanal ? "resumo da semana" : "resumo"}</h1>
    <p style="margin:0;color:#6b7280">${periodo}</p>
    <ul style="font-size:15px;margin:16px 0 0;padding-left:18px">${sel.faturas.map((f) => `<li>Fatura ${esc(f.card.name || "cartão")} ${f.status === "fechou" ? "fechada" : "aberta"} (vence ${dBR(dueDate(f.card, f.cm))}): <b>${brl(soma(f.itens))}</b> · compras novas ${brl(soma(f.itens.filter((x) => !x.antiga)))} · parcelas de compras anteriores ${brl(soma(f.itens.filter((x) => x.antiga)))}</li>`).join("")}<li>Outros gastos: <b>${brl(soma(sel.outros))}</b></li><li>Entradas: <b>${brl(te)}</b></li></ul>
    ${sel.faturas.map((f) => { const nv = f.itens.filter((x) => !x.antiga), an = f.itens.filter((x) => x.antiga); return `<h2 style="font-size:18px;margin:28px 0 0;color:${f.status === "fechou" ? "#374151" : "#be123c"}">${esc(tituloFat(f))} · ${brl(soma(f.itens))}</h2>` + tabela("Compras novas", "Estabelecimento", nv, "#111827") + tabela("Parcelas de compras anteriores", "Estabelecimento", an, "#6b7280"); }).join("")}
    ${tabela(semanal ? "Outros gastos do mês (pix, débito, boleto…)" : "Outros gastos (pix, débito, boleto…)", "Estabelecimento", sel.outros, "#b45309", partes(sel.outros))}
    ${tabela("Entradas", "Motivo", sel.entradas, "#047857")}
    <p style="font-size:12px;color:#9ca3af;margin-top:24px">Compras no cartão ficam na fatura em que caem: o que foi comprado depois do fechamento já aparece na próxima fatura. Em cada fatura, “Compras novas” são as compras do período (incluindo a 1ª parcela de um parcelamento novo) e “Parcelas de compras anteriores” são parcelas de compras feitas em meses passados.${semanal ? " Para parar o envio de sábado, desligue em Ajustes › Resumo por e-mail." : ""}</p></div>`;
  const m = (v: number) => brl(v);
  const sec = (t: string, L: Linha[], extra = "") => { let o = `*${t}*\n`, used = 0; for (let i = 0; i < L.length; i++) { const x = L[i], l = `${dBR(x.data).slice(0, 5)} · ${x.nome} · ${m(x.valor)}\n`; if (used + l.length > 1200) { o += `… e mais ${L.length - i} (veja no app)\n`; break; } o += l; used += l.length; } if (!L.length) o += "Nada no período.\n"; return o + (extra ? `_${extra}_\n` : "") + `*Subtotal: ${m(soma(L))}*\n\n`; };
  const topo = sel.faturas.map((f) => `• Fatura ${f.card.name || "cartão"} ${f.status === "fechou" ? "fechada" : "aberta"}: ${m(soma(f.itens))} (novas ${m(soma(f.itens.filter((x) => !x.antiga)))} · parcelas antigas ${m(soma(f.itens.filter((x) => x.antiga)))})`).concat([`• Outros gastos: ${m(soma(sel.outros))}`, `• Entradas: ${m(te)}`]).join("\n");
  const texto = `*Finanças da casa · ${periodo}*\n${topo}\n\n` + sel.faturas.map((f) => `*${tituloFat(f)} · ${m(soma(f.itens))}*\n\n` + sec("Compras novas", f.itens.filter((x) => !x.antiga)) + sec("Parcelas de compras anteriores", f.itens.filter((x) => x.antiga))).join("") + sec("Outros gastos (pix, débito, boleto)", sel.outros, partes(sel.outros)) + sec("Entradas", sel.entradas);
  return { html, texto, tg, te };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const url = Deno.env.get("SUPABASE_URL")!, service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const key = Deno.env.get("BREVO_API_KEY"), from = Deno.env.get("MAIL_FROM");
    const admin = createClient(url, service, { auth: { persistSession: false } });
    const body = await req.json().catch(() => ({}));
    let de: string, ate: string, auto = false;

    const cron = body.modo === "semanal" && !!req.headers.get("x-cron-secret");
    if (cron) {
      const { data: sec } = await admin.from("app_secrets").select("value").eq("name", "cron_resumo").maybeSingle();
      if (!sec?.value || req.headers.get("x-cron-secret") !== sec.value) return json({ erro: "não autorizado" }, 401);
      const { data: c } = await admin.from("docs").select("data").eq("col", "cfg").eq("id", "main").maybeSingle();
      if (c?.data?.mailWeekly === false) return json({ ok: true, pulado: "envio automático desligado" });
    } else {
      const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
      const { data: u } = await admin.auth.getUser(jwt);
      const email = u?.user?.email?.toLowerCase();
      if (!email) return json({ erro: "Entre no app para enviar." }, 401);
      const { data: m } = await admin.from("members").select("email");
      if (!(m || []).some((x: any) => String(x.email).toLowerCase() === email)) return json({ erro: "não autorizado" }, 403);
    }
    if (body.modo === "semanal") { ate = hojeBR(); de = ate.slice(0, 8) + "01"; auto = true; }
    else {
      de = String(body.de || ""); ate = String(body.ate || "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(de) || !/^\d{4}-\d{2}-\d{2}$/.test(ate) || de > ate) return json({ erro: "Datas inválidas." }, 400);
    }

    const { data: rows, error } = await admin.from("docs").select("col,data").in("col", ["tx", "cards"]);
    if (error) throw error;
    const cards: Record<string, any> = {};
    for (const r of rows || []) if (r.col === "cards" && r.data?.id) cards[r.data.id] = r.data;
    const m = montar((rows || []).filter((r: any) => r.col === "tx").map((r: any) => r.data), cards);
    const sel = selecionar(m, cards, de, ate, auto);
    const periodo = auto ? `semana até ${dBR(ate)} (mês desde ${dBR(de)})` : `${dBR(de)} a ${dBR(ate)}`;
    const { html, texto } = gerar(sel, periodo, auto);
    if (body.so_texto) return json({ ok: true, texto });
    if (!key || !from) return json({ erro: "O envio de e-mail ainda não foi configurado (falta BREVO_API_KEY ou MAIL_FROM nos segredos do Supabase)." }, 503);

    const { data: mem } = await admin.from("members").select("email");
    const to = (mem || []).map((x: any) => ({ email: String(x.email) })).filter((x) => x.email.includes("@"));
    if (!to.length) return json({ erro: "Nenhum usuário cadastrado." }, 400);
    const r = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": key, "Content-Type": "application/json", accept: "application/json" },
      body: JSON.stringify({ sender: { name: "Finanças da casa", email: from }, to, subject: `Resumo financeiro · ${auto ? "semana até " + dBR(ate) : periodo}`, htmlContent: html }),
    });
    if (!r.ok) return json({ erro: "O serviço de e-mail recusou: " + (await r.text()).slice(0, 300) }, 502);
    return json({ ok: true, enviados: to.length });
  } catch (e) {
    return json({ erro: String((e as Error)?.message || e) }, 500);
  }
});
