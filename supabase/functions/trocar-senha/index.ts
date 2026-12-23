// Troca a senha da OUTRA pessoa da casa (a própria senha o app troca direto, sem esta função).
// O app chama com o login do usuário:
//  {"modo":"quem"}                         devolve o e-mail da outra pessoa, para mostrar na tela.
//  {"modo":"trocar","senha_atual","nova"}  confere a senha de quem pediu e grava a nova senha da outra pessoa.
// O alvo nunca vem do navegador: é sempre o outro e-mail da tabela members.
import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...cors, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const url = Deno.env.get("SUPABASE_URL")!, service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const novo = () => createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } });
    const admin = novo();

    const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: u } = await admin.auth.getUser(jwt);
    const eu = u?.user?.email?.toLowerCase();
    if (!eu) return json({ erro: "Entre no app para trocar a senha." }, 401);

    const { data: m, error: em } = await admin.from("members").select("email");
    if (em) throw em;
    const membros = (m || []).map((x) => String(x.email).toLowerCase());
    if (!membros.includes(eu)) return json({ erro: "não autorizado" }, 403);
    const outros = membros.filter((e) => e !== eu);
    if (outros.length !== 1) return json({ erro: "Não encontrei a outra pessoa da casa." }, 409);

    const { data: lista, error: el } = await admin.auth.admin.listUsers({ perPage: 1000 });
    if (el) throw el;
    const alvo = lista.users.find((x) => x.email?.toLowerCase() === outros[0]);
    if (!alvo) return json({ erro: "A outra pessoa ainda não tem login no app." }, 404);

    const body = await req.json().catch(() => ({}));
    if (body.modo === "quem") return json({ ok: true, email: alvo.email });
    if (body.modo !== "trocar") return json({ erro: "Pedido inválido." }, 400);

    const atual = String(body.senha_atual || ""), nova = String(body.nova || "");
    if (nova.length < 8) return json({ erro: "A senha precisa ter pelo menos 8 caracteres." }, 400);

    // cliente separado: o login de conferência não pode trocar a identidade do admin
    const conf = novo();
    const { error: es } = await conf.auth.signInWithPassword({ email: eu, password: atual });
    if (es) {
      return es.code === "invalid_credentials"
        ? json({ erro: "Sua senha está incorreta." }, 403)
        : json({ erro: es.status === 429 ? "Muitas tentativas. Espere um pouco e tente de novo." : es.message }, es.status || 500);
    }
    await conf.auth.signOut({ scope: "local" });

    // quem foi convidado e nunca abriu o link também passa a conseguir entrar
    const { error } = await admin.auth.admin.updateUserById(alvo.id, {
      password: nova,
      ...(alvo.email_confirmed_at ? {} : { email_confirm: true }),
    });
    if (error) return json({ erro: error.code === "weak_password" ? "Senha fraca. Use uma mais longa, com letras e números." : error.message }, 400);
    return json({ ok: true, email: alvo.email });
  } catch (e) {
    return json({ erro: String((e as Error)?.message || e) }, 500);
  }
});
