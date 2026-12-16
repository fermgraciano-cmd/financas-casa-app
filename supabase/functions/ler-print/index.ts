// Lê o print do app do posto com a visão do Claude e devolve os dados do abastecimento.
// A chave da Anthropic fica só aqui (secret ANTHROPIC_API_KEY), nunca no app.
import Anthropic from "npm:@anthropic-ai/sdk";
import { createClient } from "npm:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const PROMPT = `Você vai ler o PRINT (captura de tela) de um abastecimento de combustível, normalmente do app do posto (Shell Box, Abastece Aí, Premmia etc.) ou da notificação do banco.
Responda APENAS com um objeto JSON válido, sem texto antes ou depois, neste formato:
{
  "formato": "abastecimento-casa-v1",
  "posto": "Nome do posto como aparece",
  "data": "AAAA-MM-DD",
  "hora": "HH:MM",
  "combustivel": "Gasolina comum | Gasolina aditivada | Etanol | Diesel | GNV | Outro",
  "litros": 0.00,
  "preco_litro": 0.000,
  "subtotal": 0.00,
  "desconto": 0.00,
  "total": 0.00,
  "cartao_final": "1234",
  "forma_pagamento": "credito | debito | pix | dinheiro | outro",
  "id_transacao": ""
}
Regras:
1. Números com ponto decimal, sem "R$" e sem separador de milhar.
2. "total" é o valor efetivamente pago (já com desconto). "subtotal" é antes do desconto.
3. Se um campo não aparecer, use null. Não invente.
4. "cartao_final" são os 4 últimos dígitos do cartão, se aparecerem.
5. Se o print não for de abastecimento, responda {"erro": "não é abastecimento"}.`;

const ALLOWED = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Use POST" }, 405);

  // Só membros da casa (mesma regra do banco).
  const auth = req.headers.get("Authorization") ?? "";
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: auth } },
  });
  const { data: ok, error: memErr } = await sb.rpc("is_member");
  if (memErr || ok !== true) return json({ error: "Acesso só para os membros da casa.", code: "forbidden" }, 403);

  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) return json({ error: "A leitura automática ainda não foi ativada (falta a chave da Anthropic no Supabase).", code: "sem_chave" }, 503);

  let body: { tipo?: string; media_type?: string; data?: string };
  try { body = await req.json(); } catch { return json({ error: "Corpo inválido" }, 400); }
  const media = body.media_type ?? "image/jpeg";
  if (!body.data || !ALLOWED.has(media)) return json({ error: "Envie uma imagem (JPG, PNG ou WebP)." }, 400);
  if (body.data.length > 7_000_000) return json({ error: "Imagem grande demais." }, 413);
  if ((body.tipo ?? "abastecimento") !== "abastecimento") return json({ error: "Tipo não suportado." }, 400);

  const client = new Anthropic({ apiKey: key });
  try {
    const msg = await client.beta.messages.create({
      model: "claude-opus-5-5",
      max_tokens: 4000,
      output_config: { effort: "low" },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      messages: [{
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: media as "image/jpeg", data: body.data } },
          { type: "text", text: PROMPT },
        ],
      }],
    } as any);
    if (msg.stop_reason === "refusal") return json({ error: "A leitura foi recusada. Preencha à mão." }, 422);
    const text = msg.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
    const m = text.match(/\{[\s\S]*\}/);
    if (!m) return json({ error: "Não consegui ler o print." }, 422);
    let dados: any;
    try { dados = JSON.parse(m[0]); } catch { return json({ error: "Não consegui ler o print." }, 422); }
    if (dados.erro) return json({ error: "Esse print não parece ser de abastecimento." }, 422);
    return json({ ok: true, dados });
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) return json({ error: "A chave da Anthropic é inválida.", code: "sem_chave" }, 503);
    if (e instanceof Anthropic.RateLimitError) return json({ error: "Muitas leituras seguidas. Tente em um minuto." }, 429);
    if (e instanceof Anthropic.APIError) return json({ error: "Falha na leitura: " + e.message }, 502);
    return json({ error: "Falha na leitura." }, 500);
  }
});
