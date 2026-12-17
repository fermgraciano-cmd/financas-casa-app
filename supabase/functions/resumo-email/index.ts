// Resumo de entradas e gastos por e-mail (Brevo, plano grátis: 300 e-mails/dia).
// Dois usos:
//  1) Automático aos sábados: o pg_cron chama com o cabeçalho x-cron-secret e {"modo":"semanal"}.
//     Envia o mês atual (dia 1 até hoje), se o envio automático estiver ligado nos Ajustes do app.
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

type Linha = { data: string; nome: string; valor: number; parc?: boolean };

function montar(txs: any[], de: string, ate: string) {
  const gastos: Linha[] = [], entradas: Linha[] = [];
  const dentro = (d: string) => d >= de && d <= ate;
  for (const t of txs) {
    if (!t || t.type === "xfer" || t.linkedTo || !t.date) continue;
    if (t.type === "in") {
      if (dentro(t.date)) entradas.push({ data: t.date, nome: t.desc || "Entrada", valor: +t.amount || 0 });
      continue;
    }
    const pays = Array.isArray(t.pays) && t.pays.length ? t.pays : [{ amount: t.amount, n: 1 }];
    for (const p of pays) {
      const n = Math.max(1, +p.n || 1);
      const k0 = t.parc?.k ? t.parc.k - 1 : 0, nt = t.parc?.n || n;
      for (let k = 0; k < n; k++) {
        const v = Array.isArray(p.parts) && p.parts.length === n ? +p.parts[k] : (+p.amount || 0) / n;
        const d = k ? addM(t.date, k) : t.date;
        if (!dentro(d)) continue;
        const nome = (t.desc || "Gasto") + (nt > 1 ? ` (${k0 + k + 1}/${nt})` : "");
        gastos.push({ data: d, nome, valor: Math.round(v * 100) / 100, parc: nt > 1 });
      }
    }
  }
  gastos.sort((a, b) => a.data.localeCompare(b.data));
  entradas.sort((a, b) => a.data.localeCompare(b.data));
  return { gastos, entradas };
}

function tabela(titulo: string, col2: string, L: Linha[], cor: string) {
  const tot = L.reduce((a, x) => a + x.valor, 0);
  const td = "padding:6px 8px;border-bottom:1px solid #e5e7eb;font-size:14px";
  return `<h2 style="font-size:18px;margin:24px 0 8px;color:${cor}">${titulo}</h2>
  <table style="border-collapse:collapse;width:100%;max-width:640px">
  <thead><tr style="background:#f3f4f6"><th style="${td};text-align:left">Data</th><th style="${td};text-align:left">${col2}</th><th style="${td};text-align:right">Valor</th></tr></thead>
  <tbody>${L.length ? L.map((x) => `<tr><td style="${td};white-space:nowrap">${dBR(x.data)}</td><td style="${td}">${esc(x.nome)}</td><td style="${td};text-align:right;white-space:nowrap">${brl(x.valor)}</td></tr>`).join("") : `<tr><td colspan="3" style="${td};color:#6b7280">Nada no período.</td></tr>`}</tbody>
  <tfoot><tr><td colspan="2" style="${td};font-weight:bold">Total</td><td style="${td};text-align:right;font-weight:bold;white-space:nowrap">${brl(tot)}</td></tr></tfoot></table>`;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const url = Deno.env.get("SUPABASE_URL")!, service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const key = Deno.env.get("BREVO_API_KEY"), from = Deno.env.get("MAIL_FROM");
    if (!key || !from) return json({ erro: "O envio de e-mail ainda não foi configurado (falta BREVO_API_KEY ou MAIL_FROM nos segredos do Supabase)." }, 503);
    const admin = createClient(url, service, { auth: { persistSession: false } });
    const body = await req.json().catch(() => ({}));
    let de: string, ate: string, auto = false;

    if (body.modo === "semanal") {
      const { data: sec } = await admin.from("app_secrets").select("value").eq("name", "cron_resumo").maybeSingle();
      if (!sec?.value || req.headers.get("x-cron-secret") !== sec.value) return json({ erro: "não autorizado" }, 401);
      const { data: c } = await admin.from("docs").select("data").eq("col", "cfg").eq("id", "main").maybeSingle();
      if (c?.data?.mailWeekly === false) return json({ ok: true, pulado: "envio automático desligado" });
      ate = hojeBR(); de = ate.slice(0, 8) + "01"; auto = true;
    } else {
      const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
      const { data: u } = await admin.auth.getUser(jwt);
      const email = u?.user?.email?.toLowerCase();
      if (!email) return json({ erro: "Entre no app para enviar." }, 401);
      const { data: m } = await admin.from("members").select("email");
      if (!(m || []).some((x: any) => String(x.email).toLowerCase() === email)) return json({ erro: "não autorizado" }, 403);
      de = String(body.de || ""); ate = String(body.ate || "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(de) || !/^\d{4}-\d{2}-\d{2}$/.test(ate) || de > ate) return json({ erro: "Datas inválidas." }, 400);
    }

    const { data: rows, error } = await admin.from("docs").select("data").eq("col", "tx");
    if (error) throw error;
    const { gastos, entradas } = montar((rows || []).map((r: any) => r.data), de, ate);
    const tg = gastos.reduce((a, x) => a + x.valor, 0), te = entradas.reduce((a, x) => a + x.valor, 0);
    const periodo = `${dBR(de)} a ${dBR(ate)}`;
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;color:#111827">
      <h1 style="font-size:20px;margin:0 0 4px">Finanças da casa · ${auto ? "resumo do mês" : "resumo"}</h1>
      <p style="margin:0;color:#6b7280">${periodo}</p>
      <p style="font-size:15px;margin:16px 0 0">Entradas: <b>${brl(te)}</b> · Gastos: <b>${brl(tg)}</b> · Saldo: <b>${brl(te - tg)}</b></p>
      ${tabela("Gastos do período (à vista)", "Estabelecimento", gastos.filter((x) => !x.parc), "#be123c")}
      ${tabela("Parcelas de compras parceladas", "Estabelecimento (parcela)", gastos.filter((x) => x.parc), "#b45309")}
      <p style="font-size:15px;margin:12px 0 0"><b>Total de gastos (à vista + parcelas): ${brl(tg)}</b></p>
      ${tabela("Entradas", "Motivo", entradas, "#047857")}
      <p style="font-size:12px;color:#9ca3af;margin-top:24px">Compras parceladas aparecem no mês de cada parcela, separadas dos gastos à vista. ${auto ? "Para parar o envio de sábado, desligue em Ajustes › Resumo por e-mail." : ""}</p></div>`;

    const { data: mem } = await admin.from("members").select("email");
    const to = (mem || []).map((x: any) => ({ email: String(x.email) })).filter((x) => x.email.includes("@"));
    if (!to.length) return json({ erro: "Nenhum usuário cadastrado." }, 400);
    const r = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": key, "Content-Type": "application/json", accept: "application/json" },
      body: JSON.stringify({ sender: { name: "Finanças da casa", email: from }, to, subject: `Resumo financeiro · ${periodo}`, htmlContent: html }),
    });
    if (!r.ok) return json({ erro: "O serviço de e-mail recusou: " + (await r.text()).slice(0, 300) }, 502);
    return json({ ok: true, enviados: to.length, gastos: gastos.length, entradas: entradas.length });
  } catch (e) {
    return json({ erro: String((e as Error)?.message || e) }, 500);
  }
});
