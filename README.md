# Finanças da casa

App web (um único `index.html`) para as finanças da casa, com login e dados no Supabase.

## Arquivos
- `index.html`: o app inteiro.
- `config.js`: URL e anon key públicas do Supabase.
- `schema.sql`: tabelas, regras de segurança (só os dois e-mails da casa) e a pasta privada das notas.

## Configurar o Supabase
1. No SQL Editor, rode `schema.sql`.
2. Em **Authentication › Providers › Email**, desligue "Allow new users to sign up". Assim ninguém se cadastra sozinho.
3. Em **Authentication › URL Configuration**, coloque o endereço publicado do app em *Site URL* e em *Redirect URLs*. É para lá que o link de troca de senha leva.
4. Em **Authentication › Users › Add user › Send invitation**, convide os dois e-mails. Cada pessoa cria a própria senha pelo link do e-mail.
5. Copie a URL e a anon key de **Project Settings › API** para o `config.js`.

## Senhas
Nenhuma senha fica no código. Para trocar a senha, use "Esqueci minha senha" na tela de entrada: o app manda um link para o e-mail e abre a tela de nova senha.

## Abastecimentos e leitura do print do posto
- Em **Mais › Abastecimentos** (ou no botão +), lance o abastecimento à mão ou pelo print do app do posto. O app pede km, carro e se o tanque foi completado.
- Consumo pelo método tanque cheio a tanque cheio: abastecimento parcial não fecha o ciclo, mas os litros dele entram no próximo tanque cheio.
- A leitura automática do print usa a função `supabase/functions/ler-print` (visão do Claude). Ela só atende os membros da casa e precisa do secret `ANTHROPIC_API_KEY` em **Edge Functions › Secrets** no Supabase. Sem a chave, o app oferece o prompt para colar no ChatGPT.

## Notas x fatura do cartão
Ao salvar uma nota (ou abastecimento), o app procura transações importadas da fatura com valor e data parecidos e pergunta "é esta?". Vinculadas, contam uma vez só. Se não achar, a compra fica marcada "sem vínculo com cartão" e o app avisa quando a fatura trouxer uma compra parecida.
