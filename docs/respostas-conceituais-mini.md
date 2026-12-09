# Desafio Técnico CaseCellShop

Parte 1.A - Perguntas Conceituais

## Pergunta 1 — Diagnóstico, trade-offs e arquitetura alvo

> **Estimativa de carga no pico:**\
> 1 milhão de venda/mês → \~0,4 venda/s; fator de segurança de 10x para picos → \~4 venda/s\
> \+ 7 a 8 requisições ao ERP (preço, estoque, frete…) → \~**30 req/s** de venda.\
> Geralmente em e-commerce 80% do tráfego é vitrine (leitura), 20% é escrita:\
> vitrine soma \~120 req/s → total pode chegar a \~150 req/s síncronos no ERP no pico.

Os três problemas têm a mesma origem: a loja depende do ERP em tempo real para tudo, e o ERP não foi feito
para tráfego de internet.

**Vitrine lenta.** Cada acesso vira uma consulta no ERP. O cliente desiste, a empresa perde venda no pico e
o ERP fica lento também para o faturamento.

- Cache na vitrine (Redis): barato, simples e rápido. O dado pode ficar alguns segundos defasado.
- Cache + banco próprio da loja: mais trabalho, porque exige sincronizar com o ERP, mas a vitrine fica no
  ar mesmo com o ERP fora.
- CDN para o catálogo: a menor latência, mas nessa escala o ganho sobre o Redis é pequeno.

| Critério | Cache na vitrine | Cache + banco próprio | CDN para o catálogo |
|---|---|---|---|
| Custo | Baixo (Redis) | Médio (banco + worker) | Médio (CDN + Redis) |
| Complexidade | Baixa | Média (sincronização) | Média (invalidação da CDN) |
| Latência | ms no acerto; miss vai ao ERP | ms e estável, sem depender do ERP | A menor possível |
| Consistência | Defasada até o TTL | Defasada até a próxima sincronização | Catálogo defasado; preço e estoque com TTL curto |
| Esforço operacional | Baixo | Médio (monitorar a sincronização) | Médio |

Eu começaria pelo cache e evoluiria para o banco próprio.

**Venda sem estoque.** A loja consulta o estoque e só depois dá baixa no ERP. Entre uma coisa e outra, dois
clientes compram a mesma unidade. Isso gera cancelamento, estorno e reclamação.

- Lock no Redis por produto: simples, mas deixa a compra lenta e não garante, porque o lock pode expirar
  antes de o ERP responder.
- Reserva no banco da loja: o estoque é reservado num único comando no banco, que só aceita se houver
  saldo. Custa manter um banco e sincronizar com o ERP, mas é o único caminho que impede a venda sem estoque.

| Critério | Lock no Redis por produto | Reserva no banco da loja |
|---|---|---|
| Custo | Baixo | Médio (banco + worker de sincronização) |
| Complexidade | Média (expiração do lock, falhas) | Média (reserva, expiração, sincronização) |
| Latência | Aumenta (uma compra por vez) | Baixa (um comando no banco) |
| Consistência | Não garante | Garante: não vende sem saldo |
| Esforço operacional | Médio (locks presos) | Médio (reconciliação com o ERP) |

Eu iria de reserva no banco da loja.

**Checkout frágil.** O cliente espera o ERP faturar. Se o ERP demora, o cliente vê erro, tenta de novo e
gera pedido duplicado, e ninguém sabe em que ponto o pedido parou.

- Manter síncrono, com timeout, retry e chave de idempotência: simples e acaba com a duplicação, mas a loja
  continua limitada à velocidade do ERP.
- Checkout assíncrono com fila: a loja grava o pedido, responde na hora e um worker envia ao ERP depois.
  Tem mais peças para operar, mas aguenta o pico e o ERP fora do ar.

| Critério | Síncrono protegido | Assíncrono com fila |
|---|---|---|
| Custo | Baixo | Médio (fila + workers) |
| Complexidade | Baixa | Alta |
| Latência | Depende do ERP | Resposta imediata; confirmação depois |
| Consistência | Sem pedido duplicado | Sem pedido duplicado nem perdido |
| Esforço operacional | Baixo | Médio (monitorar fila e DLQ) |

Eu faria o síncrono protegido primeiro e o assíncrono como alvo.

**Arquitetura em 30, 60 e 90 dias**

- **30 dias:** cache na vitrine, banco próprio da loja com reserva de estoque, idempotência no checkout,
  logs e métricas básicas.
- **60 dias:** fila e workers para enviar os pedidos ao ERP, worker de sincronização de preço e saldo,
  reconciliação dos pedidos com o ERP, traces e alertas.
- **90 dias:** reconciliação contínua de saldo, SLOs com dashboard e runbook, teste de carga e migração para
  serviços gerenciados.

## Pergunta 2 — Cache, invalidação e performance da vitrine

**Onde fica o cache**

- CDN e navegador: imagens e textos do catálogo, que quase não mudam.
- Redis, entre a API e a fonte de dados: produtos, preço e estoque.
- Checkout: sem cache. Preço e estoque são conferidos no banco na hora da compra, então um dado defasado na
  vitrine nunca vira venda errada.

**Como funciona**

- **TTL:** longo para catálogo, minutos para preço, segundos para estoque.
- **Invalidação:** quando a sincronização grava uma mudança de preço ou estoque, apaga a chave do produto no
  Redis. O TTL fica como rede de segurança.
- **Cache-aside e refresh-ahead:** no miss, busca na fonte e grava. Os produtos mais acessados são
  renovados antes de expirar.
- **Fallback:** se o Redis cair, lê do banco. Se a fonte cair, serve o último valor conhecido.
- **Stampede:** quando uma chave expira, só uma requisição busca na fonte; as outras recebem o valor
  anterior.

**Métricas**

- Melhorou? Hit ratio, latência do GET /products antes e depois, e quantas chamadas ainda chegam ao ERP.
- Sem dado velho? Idade do dado servido, atraso da sincronização e, principalmente, quantos checkouts são
  recusados por "preço mudou" ou "sem estoque".

## Pergunta 3 — Observabilidade

**Logs:** em JSON, um por evento de negócio (pedido criado, enviado ao ERP, falhou). Campos obrigatórios:
data, nível, serviço, nome do evento, `requestId` e `correlationId`. Quando existir, `orderId`.

**Métricas**

| | Counter | Gauge | Histogram |
|---|---|---|---|
| Cache | hit e miss | memória usada | idade do dado |
| Checkout | pedidos aceitos e recusados | reservas ativas | latência |
| Fila | mensagens processadas, retry e DLQ | tamanho da fila | tempo até o desfecho |
| ERP | chamadas com sucesso, erro e timeout | atraso da sincronização | latência |

**Traces:** no GET /products, da requisição ao cache e à fonte de dados. No POST /checkout, o mesmo trace
segue da requisição até o worker e a chamada ao ERP, passando pela fila.

**SLO:** 99,9% das requisições sem erro, checkout em menos de 500 ms e pedido resolvido em até 1 minuto.

**Alertas:** erro acima do SLO, fila crescendo, mensagem na DLQ, ERP com muitos timeouts e divergência de
estoque entre a loja e o ERP.

**Dashboard:** um painel com vitrine, checkout, fila e ERP.

**Runbook:** para cada alerta, como confirmar, onde investigar (logs pelo `orderId` e o trace) e como
resolver.

## Pergunta 4 — Concorrência, estoque e idempotência

Checar o estoque e depois gravar são dois passos. Duas compras ao mesmo tempo leem o mesmo saldo e as duas
passam.

- **Atomic update condicional:** um único `UPDATE` que só reserva se houver saldo. Simples e seguro.
- **Pessimistic lock:** trava a linha, confere e grava. Funciona, mas segura o lock por mais tempo.
- **Reserva de estoque:** separa o reservado do vendido. A unidade fica presa até o pedido ser concluído ou
  falhar.
- **Distributed lock:** lock no Redis. Pode expirar no meio e é mais uma dependência na compra.

Eu usaria a reserva de estoque, gravada com um atomic update, na mesma transação do pedido.

**Idempotência:** o cliente envia uma chave única por compra. Se a mesma chave chegar de novo (retry ou
duplo clique), a loja devolve o pedido já criado. O worker faz o mesmo: ignora a mensagem de um pedido já
processado.

**Teste:** disparar 50 compras ao mesmo tempo para 5 unidades, num banco real, e conferir que exatamente 5
passam.

## Pergunta 5 — Mensageria, resiliência, contrato e IA

Nem antes, nem depois. Se publicar antes de gravar e a gravação falhar, existe mensagem sem pedido. Se
publicar depois e o processo cair no meio, existe pedido sem mensagem.

A saída é o outbox: o pedido e o evento são gravados na mesma transação do banco, e um processo separado
publica o evento na fila. A mensagem pode chegar duplicada, então o worker é idempotente.

- **Retry:** na fila, com espera crescente entre as tentativas. Em caso de timeout, a loja consulta o ERP
  antes de enviar de novo, para não duplicar.
- **DLQ:** depois de algumas tentativas, a mensagem vai para uma fila separada, com alerta, e pode ser
  reprocessada.
- **OpenAPI:** o contrato das rotas, com os formatos de sucesso e de erro, gerado do mesmo schema que
  valida a requisição.
- **Testes:** concorrência no estoque, idempotência, retry até a DLQ e ERP simulado com falhas.
- **IA:** usei em passos pequenos, com um prompt escrito e revisado antes de cada um e testes antes do
  código. Nada entra sem a minha revisão. Os prompts estão no PROMPTS.md do repositório.

---

Repositório da mini-tarefa: https://github.com/RicardoFredes/case-cell-shop
