// Resumo de entradas e gastos por e-mail (Brevo, plano grátis: 300 e-mails/dia).
// Dois usos:
//  1) Automático aos sábados: o pg_cron chama com o cabeçalho x-cron-secret e {"modo":"semanal"}.
//     Primeiro, em destaque, só o que foi comprado na semana, por categoria. Depois:
//     Cartões: a fatura aberta de cada um (e a anterior, se fechou nesta semana, com o subtotal dela).
//     Pix, débito, boleto e entradas: do dia 1 do mês até hoje. Só envia se estiver ligado nos Ajustes.
//  {"so_texto":true} devolve o texto (para o WhatsApp) sem enviar e-mail.
//  2) Manual: o app chama com o login do usuário e {"modo":"manual","de":"AAAA-MM-DD","ate":"AAAA-MM-DD"}.
//     Com "so_novos":true vai só o que foi comprado no período, sem faturas nem parcelas de compras antigas.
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

type Gasto = { data: string; nome: string; valor: number; onde: string; pago: string };
type Grupo = { nome: string; cor: string; valor: number; subs: Record<string, number> };
type Semana = { de: string; ate: string; total: number; anterior: number; gastos: Gasto[]; grupos: Grupo[]; ultimo: string; avulso?: boolean };
const METODOS: Record<string, string> = { pix: "Pix", credito: "Crédito", debito: "Débito", dinheiro: "Dinheiro", transf: "Transferência", boleto: "Boleto" };

// a semana do resumo: no sábado, os 7 dias fechados de sábado a sexta (o e-mail sai de manhã, com o sábado ainda
// começando; assim nenhum dia fica de fora nem conta duas vezes). Nos outros dias, os últimos 7 dias com hoje.
function limitesSemana(hoje: string) {
  const ate = new Date(hoje + "T12:00:00Z").getUTCDay() === 6 ? minusDays(hoje, 1) : hoje;
  return { de: minusDays(ate, 6), ate };
}

// o que foi comprado na semana (ou no período escolhido), pela data da compra e pelo valor cheio (parcelado também);
// parcelas de compras antigas não entram: elas aparecem nas faturas
function gastosDaSemana(txs: any[], cards: Record<string, any>, cats: any[], de: string, ate: string): Semana {
  const gastos: Gasto[] = [], grupos: Record<string, Grupo> = {};
  const dias = Math.round((Date.parse(ate) - Date.parse(de)) / 864e5) + 1; // compara com o período anterior do mesmo tamanho
  const antDe = minusDays(de, dias), antAte = minusDays(de, 1);
  let anterior = 0, ultimo = "";
  for (const t of txs) {
    if (!t || t.type !== "out" || t.linkedTo || !t.date || t.date > ate) continue;
    const dp = String(t.desc || "").match(/parcela\s*(\d+)\s*\/\s*\d+/i);
    if (t.parc?.k > 1 || (dp && +dp[1] > 1)) continue;
    if (t.date > ultimo) ultimo = t.date;
    if (t.date < antDe) continue;
    const pays = Array.isArray(t.pays) && t.pays.length ? t.pays : [{ amount: t.amount, n: 1 }];
    const valor = Math.round(pays.reduce((a: number, p: any) => a + (+p.amount || 0), 0) * 100) / 100;
    if (t.date <= antAte) { anterior += valor; continue; }
    const itens = Array.isArray(t.items) && t.items.length ? t.items : [{ amount: valor, cat: t.cat, sub: t.sub }];
    const tot = itens.reduce((a: number, i: any) => a + (+i.amount || 0), 0);
    const nomes = new Set<string>();
    itens.forEach((i: any) => {
      const c = cats.find((x) => x.id === (i.cat || t.cat)), sb = (c?.subs || []).find((x: any) => x.id === (i.sub || t.sub));
      const nome = c?.name || "Sem categoria", v = tot ? valor * (+i.amount || 0) / tot : valor / itens.length;
      const g = grupos[nome] = grupos[nome] || { nome, cor: /^#[0-9a-f]{3,8}$/i.test(c?.color || "") ? c.color : "#6b7280", valor: 0, subs: {} };
      g.valor += v;
      if (sb?.name) g.subs[sb.name] = (g.subs[sb.name] || 0) + v;
      nomes.add(sb?.name || nome);
    });
    const pago = pays.map((p: any) => {
      const n = Math.max(1, +p.n || 1), c = p.method === "credito" && cards[p.card]?.name;
      return (c || METODOS[p.method] || "Outro") + (n > 1 ? ` em ${n}x` : "");
    });
    gastos.push({ data: t.date, nome: t.desc || "Gasto", valor, onde: [...nomes].join(", "), pago: [...new Set(pago)].join(" + ") });
  }
  gastos.sort((a, b) => a.data.localeCompare(b.data));
  return { de, ate, total: gastos.reduce((a, x) => a + x.valor, 0), anterior, gastos, grupos: Object.values(grupos).sort((a, b) => b.valor - a.valor), ultimo };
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

const dCurta = (d: string) => dBR(d).slice(0, 5);
const subsDe = (g: Grupo) => Object.entries(g.subs).sort((a, b) => b[1] - a[1]);
const rotulo = (s: Semana) => (s.avulso ? "Gastos novos do período" : "Gastos só desta semana");
const intervalo = (s: Semana) => (s.avulso ? `${dBR(s.de)} a ${dBR(s.ate)}` : `${dCurta(s.de)} a ${dCurta(s.ate)}`);
const comparar = (s: Semana) => {
  if (s.avulso) return ""; // o período escolhido pode ter qualquer tamanho: não há "semana anterior" para comparar
  if (s.anterior <= 0) return "";
  const d = Math.round((s.total - s.anterior) * 100) / 100;
  return d === 0 ? "Igual à semana anterior" : `${brl(Math.abs(d))} a ${d > 0 ? "mais" : "menos"} que na semana anterior (${brl(s.anterior)})`;
};
const semGastos = (s: Semana) => `Nenhum gasto novo lançado com data ${s.avulso ? "deste período" : "desta semana"}.` + (s.ultimo ? ` O último lançado no app é de ${dBR(s.ultimo)}.` : "");

function destaqueHtml(s: Semana) {
  const pct = (g: Grupo) => (s.total > 0 ? Math.max(0, Math.min(100, Math.round((g.valor / s.total) * 100))) : 0);
  const td = "padding:7px 0;border-bottom:1px solid #dbeafe;font-size:14px;vertical-align:top";
  const sub = "margin:18px 0 4px;font-size:15px;color:#1e3a8a";
  return `<div style="max-width:600px;margin:16px 0 0;padding:18px 20px;background:#eff6ff;border:2px solid #2563eb;border-radius:12px">
    <div style="font-size:14px;font-weight:bold;color:#1e3a8a">${rotulo(s)} · ${intervalo(s)}</div>
    <div style="font-size:34px;line-height:1.2;font-weight:bold;margin:4px 0">${brl(s.total)}</div>
    ${s.gastos.length && comparar(s) ? `<div style="font-size:14px;color:#374151">${comparar(s)}</div>` : ""}
    ${!s.gastos.length ? `<div style="font-size:14px;color:#374151">${semGastos(s)}</div>` : `<h3 style="${sub}">Onde foi gasto</h3>
    ${s.grupos.map((g) => `<table role="presentation" style="border-collapse:collapse;width:100%;margin:10px 0 0"><tr><td style="padding:0;font-size:15px;font-weight:bold">${esc(g.nome)}</td><td style="padding:0;font-size:15px;font-weight:bold;text-align:right;white-space:nowrap">${brl(g.valor)} <span style="font-weight:normal;color:#4b5563">· ${pct(g)}%</span></td></tr></table>
    <div style="background:#dbeafe;border-radius:4px;height:8px;margin:4px 0"><div style="background:${g.cor};border-radius:4px;height:8px;width:${pct(g)}%"></div></div>
    ${subsDe(g).length ? `<div style="font-size:13px;color:#4b5563">${subsDe(g).map(([n, v]) => `${esc(n)} ${brl(v)}`).join(" · ")}</div>` : ""}`).join("")}
    <h3 style="${sub}">Compras ${s.avulso ? "do período" : "da semana"}</h3>
    <table style="border-collapse:collapse;width:100%"><tbody>${s.gastos.map((x) => `<tr><td style="${td};white-space:nowrap;padding-right:10px">${dCurta(x.data)}</td><td style="${td}">${esc(x.nome)}<div style="font-size:12px;color:#4b5563">${esc(x.onde)} · ${esc(x.pago)}</div></td><td style="${td};text-align:right;white-space:nowrap;padding-left:10px">${brl(x.valor)}</td></tr>`).join("")}</tbody></table>
    <p style="font-size:12px;color:#4b5563;margin:12px 0 0">Conta pela data da compra. Compra parcelada entra com o valor total; parcelas de compras antigas ${s.avulso ? "não entram aqui" : "ficam só nas faturas, abaixo"}.</p>`}
  </div>${s.avulso ? "" : `
  <h2 style="font-size:18px;margin:32px 0 0">Faturas e mês</h2>`}`;
}

function destaqueTexto(s: Semana) {
  const fim = s.avulso ? "" : "\n*Faturas e mês*\n";
  let o = `*${rotulo(s).toUpperCase()} (${intervalo(s)}): ${brl(s.total)}*\n`;
  if (!s.gastos.length) return o + semGastos(s) + "\n" + fim;
  if (comparar(s)) o += `_${comparar(s)}_\n`;
  o += "\n*Onde foi gasto*\n" + s.grupos.map((g) => `• ${g.nome}: ${brl(g.valor)}${subsDe(g).length ? ` (${subsDe(g).map(([n, v]) => `${n} ${brl(v)}`).join(", ")})` : ""}\n`).join("") + `\n*Compras ${s.avulso ? "do período" : "da semana"}*\n`;
  let usado = 0;
  for (let i = 0; i < s.gastos.length; i++) {
    const x = s.gastos[i], l = `${dCurta(x.data)} · ${x.nome} · ${brl(x.valor)} · ${x.pago}\n`;
    if (usado + l.length > (s.avulso ? 3000 : 1200)) { o += `… e mais ${s.gastos.length - i} (veja no app)\n`; break; }
    o += l; usado += l.length;
  }
  return o + fim;
}

function gerar(sel: ReturnType<typeof selecionar>, periodo: string, semanal: boolean, semana: Semana | null) {
  const tg = sel.faturas.reduce((a, f) => a + soma(f.itens), 0) + soma(sel.outros), te = soma(sel.entradas);
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;color:#111827">
    <h1 style="font-size:20px;margin:0 0 4px">Finanças da casa · ${semanal ? "resumo da semana" : "resumo"}</h1>
    <p style="margin:0;color:#6b7280">${periodo}</p>
    ${semana ? destaqueHtml(semana).replace(/R\$ /g, "R$&nbsp;") : ""}
    <ul style="font-size:15px;margin:16px 0 0;padding-left:18px">${sel.faturas.map((f) => `<li>Fatura ${esc(f.card.name || "cartão")} ${f.status === "fechou" ? "fechada" : "aberta"} (vence ${dBR(dueDate(f.card, f.cm))}): <b>${brl(soma(f.itens))}</b> · compras novas ${brl(soma(f.itens.filter((x) => !x.antiga)))} · parcelas de compras anteriores ${brl(soma(f.itens.filter((x) => x.antiga)))}</li>`).join("")}<li>Outros gastos: <b>${brl(soma(sel.outros))}</b></li><li>Entradas: <b>${brl(te)}</b></li></ul>
    ${sel.faturas.map((f) => { const nv = f.itens.filter((x) => !x.antiga), an = f.itens.filter((x) => x.antiga); return `<h2 style="font-size:18px;margin:28px 0 0;color:${f.status === "fechou" ? "#374151" : "#be123c"}">${esc(tituloFat(f))} · ${brl(soma(f.itens))}</h2>` + tabela("Compras novas", "Estabelecimento", nv, "#111827") + tabela("Parcelas de compras anteriores", "Estabelecimento", an, "#6b7280"); }).join("")}
    ${tabela(semanal ? "Outros gastos do mês (pix, débito, boleto…)" : "Outros gastos (pix, débito, boleto…)", "Estabelecimento", sel.outros, "#b45309", partes(sel.outros))}
    ${tabela("Entradas", "Motivo", sel.entradas, "#047857")}
    <p style="font-size:12px;color:#9ca3af;margin-top:24px">Compras no cartão ficam na fatura em que caem: o que foi comprado depois do fechamento já aparece na próxima fatura. Em cada fatura, “Compras novas” são as compras do período (incluindo a 1ª parcela de um parcelamento novo) e “Parcelas de compras anteriores” são parcelas de compras feitas em meses passados.${semanal ? " Para parar o envio de sábado, desligue em Ajustes › Resumo por e-mail." : ""}</p></div>`;
  const m = (v: number) => brl(v);
  const sec = (t: string, L: Linha[], extra = "") => { let o = `*${t}*\n`, used = 0; for (let i = 0; i < L.length; i++) { const x = L[i], l = `${dBR(x.data).slice(0, 5)} · ${x.nome} · ${m(x.valor)}\n`; if (used + l.length > 1200) { o += `… e mais ${L.length - i} (veja no app)\n`; break; } o += l; used += l.length; } if (!L.length) o += "Nada no período.\n"; return o + (extra ? `_${extra}_\n` : "") + `*Subtotal: ${m(soma(L))}*\n\n`; };
  const topo = sel.faturas.map((f) => `• Fatura ${f.card.name || "cartão"} ${f.status === "fechou" ? "fechada" : "aberta"}: ${m(soma(f.itens))} (novas ${m(soma(f.itens.filter((x) => !x.antiga)))} · parcelas antigas ${m(soma(f.itens.filter((x) => x.antiga)))})`).concat([`• Outros gastos: ${m(soma(sel.outros))}`, `• Entradas: ${m(te)}`]).join("\n");
  const texto = `*Finanças da casa · ${periodo}*\n${semana ? "\n" + destaqueTexto(semana) : ""}${topo}\n\n` + sel.faturas.map((f) => `*${tituloFat(f)} · ${m(soma(f.itens))}*\n\n` + sec("Compras novas", f.itens.filter((x) => !x.antiga)) + sec("Parcelas de compras anteriores", f.itens.filter((x) => x.antiga))).join("") + sec("Outros gastos (pix, débito, boleto)", sel.outros, partes(sel.outros)) + sec("Entradas", sel.entradas);
  return { html, texto, tg, te };
}

// só os gastos novos do período escolhido
function gerarNovos(s: Semana) {
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;color:#111827">
    <h1 style="font-size:20px;margin:0 0 4px">Finanças da casa · gastos novos</h1>
    ${destaqueHtml(s).replace(/R\$ /g, "R$&nbsp;")}</div>`;
  return { html, texto: `*Finanças da casa*\n\n${destaqueTexto(s)}` };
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

    const { data: rows, error } = await admin.from("docs").select("col,data").in("col", ["tx", "cards", "cfg"]);
    if (error) throw error;
    const cards: Record<string, any> = {};
    for (const r of rows || []) if (r.col === "cards" && r.data?.id) cards[r.data.id] = r.data;
    const txs = (rows || []).filter((r: any) => r.col === "tx").map((r: any) => r.data);
    const m = montar(txs, cards);
    const sel = selecionar(m, cards, de, ate, auto);
    const periodo = auto ? `resumo de ${dBR(ate)}` : `${dBR(de)} a ${dBR(ate)}`;
    const cats = (rows || []).find((r: any) => r.col === "cfg" && Array.isArray(r.data?.cats))?.data.cats || [];
    const lim = limitesSemana(ate), semana = auto ? gastosDaSemana(txs, cards, cats, lim.de, lim.ate) : null;
    const novos = !auto && body.so_novos === true;
    const { html, texto } = novos ? gerarNovos({ ...gastosDaSemana(txs, cards, cats, de, ate), avulso: true }) : gerar(sel, periodo, auto, semana);
    if (body.so_texto) return json({ ok: true, texto });
    if (!key || !from) return json({ erro: "O envio de e-mail ainda não foi configurado (falta BREVO_API_KEY ou MAIL_FROM nos segredos do Supabase)." }, 503);

    const { data: mem } = await admin.from("members").select("email");
    const to = (mem || []).map((x: any) => ({ email: String(x.email) })).filter((x) => x.email.includes("@"));
    if (!to.length) return json({ erro: "Nenhum usuário cadastrado." }, 400);
    const r = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": key, "Content-Type": "application/json", accept: "application/json" },
      body: JSON.stringify({ sender: { name: "Finanças da casa", email: from }, to, subject: `${novos ? "Gastos novos" : "Resumo financeiro"} · ${auto ? "semana até " + dBR(ate) : periodo}`, htmlContent: html }),
    });
    if (!r.ok) return json({ erro: "O serviço de e-mail recusou: " + (await r.text()).slice(0, 300) }, 502);
    return json({ ok: true, enviados: to.length });
  } catch (e) {
    return json({ erro: String((e as Error)?.message || e) }, 500);
  }
});
