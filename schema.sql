-- Finanças da casa · estrutura do banco (Supabase)
-- Rode no SQL Editor do projeto. Começa vazio.

-- 1) Quem pode usar o app (só vocês dois)
create table if not exists public.members (
  email text primary key
);
-- Os e-mails da casa NÃO ficam neste arquivo (o repositório é público).
-- Cadastre-os direto no SQL Editor do Supabase:
--   insert into public.members(email) values ('email1@exemplo.com'), ('email2@exemplo.com');
alter table public.members enable row level security;
-- ninguém lê/escreve a lista pelo app (só pelo painel)

create or replace function public.is_member() returns boolean
language sql stable security definer set search_path = public as $$
  select exists(select 1 from public.members m where lower(m.email) = lower(auth.jwt() ->> 'email'));
$$;

-- 2) Dados do app: um documento JSON por item (lançamentos, cartões, metas…)
create table if not exists public.docs (
  col text not null,          -- tx, cards, fixed, goals, inv, mov, acc, fuel, prod, shop, buys, cfg
  id  text not null,
  data jsonb not null,
  updated_by text,
  updated_at timestamptz not null default now(),
  primary key (col, id)
);
alter table public.docs enable row level security;
-- projetos novos do Supabase não dão acesso automático às tabelas: libera para quem está logado (a RLS abaixo filtra só os membros)
grant select, insert, update, delete on public.docs to authenticated;

drop policy if exists "membros leem" on public.docs;
drop policy if exists "membros inserem" on public.docs;
drop policy if exists "membros alteram" on public.docs;
drop policy if exists "membros apagam" on public.docs;
create policy "membros leem"    on public.docs for select to authenticated using (public.is_member());
create policy "membros inserem" on public.docs for insert to authenticated with check (public.is_member());
create policy "membros alteram" on public.docs for update to authenticated using (public.is_member()) with check (public.is_member());
create policy "membros apagam"  on public.docs for delete to authenticated using (public.is_member());

create or replace function public.touch_docs() returns trigger language plpgsql as $$
begin new.updated_at = now(); return new; end $$;
drop trigger if exists docs_touch on public.docs;
create trigger docs_touch before update on public.docs for each row execute function public.touch_docs();

-- tempo real (os dois veem as mudanças na hora)
alter table public.docs replica identity full;
do $$ begin
  alter publication supabase_realtime add table public.docs;
exception when duplicate_object then null; end $$;

-- 3) Fotos/PDFs das notas fiscais (privado)
insert into storage.buckets (id, name, public) values ('notas', 'notas', false)
on conflict (id) do nothing;

drop policy if exists "notas membros leem" on storage.objects;
drop policy if exists "notas membros enviam" on storage.objects;
drop policy if exists "notas membros apagam" on storage.objects;
create policy "notas membros leem"   on storage.objects for select to authenticated using (bucket_id = 'notas' and public.is_member());
create policy "notas membros enviam" on storage.objects for insert to authenticated with check (bucket_id = 'notas' and public.is_member());
create policy "notas membros apagam" on storage.objects for delete to authenticated using (bucket_id = 'notas' and public.is_member());

-- Resumo por e-mail (função resumo-email): a função lê com a service_role
create table if not exists public.app_secrets (name text primary key, value text not null);
alter table public.app_secrets enable row level security;
revoke all on public.app_secrets from anon, authenticated;
grant usage on schema public to service_role;
grant select on public.docs, public.members, public.app_secrets to service_role;
