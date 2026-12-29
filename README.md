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
Nenhuma senha fica no código.
- **Mais › Ajustes › Senhas**: troca a própria senha ou a da outra pessoa da casa. Nos dois casos o app pede a senha de quem está logado.
- **"Esqueci minha senha"**, na tela de entrada: o app manda um link para o e-mail e abre a tela de nova senha.

A senha da outra pessoa é trocada pela função `supabase/functions/trocar-senha`, porque isso exige a service_role, que nunca vai para o navegador. A função só aceita quem está em `members`, confere a senha de quem pediu e sempre age sobre o outro e-mail da tabela. Publique com a verificação de JWT ligada.

## Onde fica cada coisa
As telas de **Mais** saem da constante `GROUPS` no `index.html`, agrupadas por assunto. Tela nova: crie `V.rota` e acrescente uma linha no grupo dela.
- **Dinheiro**: Contas; Cartões (importar fatura, com o histórico das importações).
- **Contas da casa**: Contas fixas (foto ou PDF de cada conta); Calendário.
- **Compras e carro**: Compras gerais, Mercado, Abastecimentos.
- **Planejar**: Planejamento (limites e alertas); Metas (IPCA); Investimentos (CDI).
- **App**: Enviar resumo; Ajustes.

## Abastecimentos
- Em **Mais › Abastecimentos** (ou no botão Lançar (+)), lance o abastecimento pelo print do posto do mesmo jeito das notas e faturas (prompt + print no ChatGPT ou Claude, cola a resposta, sem custo) ou à mão. O app pede km, carro e se completou o tanque.
- Consumo pelo método tanque cheio a tanque cheio: abastecimento parcial não fecha o ciclo, mas os litros dele entram no próximo tanque cheio.

## Compras gerais
Em **Mais › Compras gerais**: gastos do dia a dia do mês (farmácia, restaurantes, roupas…), por tipo. A separação do mercado é automática, pelo nome do local e pela categoria de maior valor (`grpOf`), e pode ser trocada em cada gasto no campo “Mostrar em” (`grp`). Contas fixas, moradia, assinaturas, impostos e combustível não entram.

## Mercado: lista, preços pagos e "comprando"
Em **Mais › Mercado**. Usa as coleções `prod` (nomes e produtos juntados) e `shop` (lista, um documento por item) e `buys` (compras concluídas) da tabela `docs`, sem mudar o banco.
- **Preços pagos**: cada item de nota vira histórico do produto, por local, com preço por kg, litro ou unidade. O prompt da nota pede peso e tamanho da embalagem; em notas antigas o app lê o tamanho pelo nome ("500ml", "5kg", "(2x)"). Dá para corrigir a medida, renomear e juntar produtos.
- **Lista**: compartilhada, com categoria, essencial e observação por produto, compras anteriores para ver e editar, com sugestões do que está na hora de repor, dos mais comprados e de itens comuns de mercado.
- **Importar lista**: foto pelo ChatGPT ou Claude (prompt + colar a resposta, `lista-casa-v1`) ou texto do WhatsApp colado direto, lido no próprio app. Reconhece o próprio prompt colado por engano, aproveita os itens de uma resposta cortada e avisa quando a contagem não bate. Mostra os itens para conferir antes de incluir.
- **Comprando**: digite o preço de cada item para ver a soma e a comparação com o histórico. Sem internet, a lista fica no aparelho e é enviada quando o sinal volta. Dá para pôr no carrinho com dados faltando e completar depois. O peso entra sozinho com três casas (1250 vira 1,250 kg).
- **Próxima lista**: item não encontrado ou não comprado sai da lista atual (`next` no documento de `shop`) e volta sozinho quando a compra é concluída. Também dá para excluir de vez.
- **Medidas**: além de g, kg, ml, litro e unidades, dá para criar outras em “Nova medida…” (ex.: metros). Ficam em `cfg.units` e valem para os dois.
- **Concluir**: importar a nota depois, lançar o gasto na hora ou não lançar (`skip`). Ao lançar, por nota ou na hora, o app exige a forma de pagamento e o cartão ou conta, sem escolher sozinho quando há mais de um.
- **Conferência com a nota**: ao concluir, a compra fica guardada. Quando a nota entra, o app mostra as diferenças e, com a confirmação, valem os valores da nota. Se o gasto já tinha sido lançado na hora, o da nota entra no lugar dele.

## Campos de valor
Inputs com `data-m="2"` (ou `3`, preço por litro) recebem a vírgula sozinhos: digitar 1002 vira 10,02.

## Notas x fatura do cartão
Ao salvar uma nota (ou abastecimento), o app procura transações importadas da fatura com valor e data parecidos e pergunta "é esta?". Vinculadas, contam uma vez só. Se não achar, a compra fica marcada "sem vínculo com cartão" e o app avisa quando a fatura trouxer uma compra parecida.

## Cartões: cancelado x excluído
- **Cartão cancelado** (Cartões › Editar › Cartão cancelado): some das opções de novos lançamentos, e as compras e faturas antigas ficam.
- **Excluir**: apaga o cartão e tudo o que veio dele (compras, parcelas, pagamentos de fatura), com Desfazer logo depois. Use para cartão cadastrado por engano.

## Resumo por e-mail (custo zero)
Função `supabase/functions/resumo-email` + Brevo (plano grátis, 300 e-mails/dia).
- Automático: todo sábado às 8h (Brasília), pelo `pg_cron`, com o mês atual. Liga e desliga em Mais › Enviar resumo.
- Manual: em Mais › Enviar resumo › Enviar agora, escolhendo as datas.
- WhatsApp (grátis, sem chave): "Enviar pelo WhatsApp" (período escolhido) e "Resumo do mês atual pelo WhatsApp" abrem o WhatsApp com o texto pronto; é só escolher o contato e enviar.
- Configuração: criar conta grátis na Brevo, confirmar o e-mail remetente (Senders), gerar uma API key (SMTP & API) e salvar em Supabase › Edge Functions › Secrets como `BREVO_API_KEY` e `MAIL_FROM` (o e-mail remetente confirmado).
