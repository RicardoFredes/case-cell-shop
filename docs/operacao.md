# Operação

Dois casos terminam fora dos fluxos automáticos e pedem alguém: mensagem na DLQ e pedido que esgotou a
reconciliação sem resposta do ERP. As rotas em `/devtools/ops` agem sobre eles **pelas mesmas transições
condicionais** do worker e da reconciliação, nunca por `UPDATE` livre, e nunca chamam o ERP. O roteiro está
em [`http/ops.http`](../http/ops.http).

| Ação | Rota | Por que é segura |
|---|---|---|
| Listar a DLQ | `GET /devtools/ops/dead-letters?status=pending\|resolved&type=&reason=` | Só leitura; mais antiga primeiro, com o payload inteiro |
| Reprocessar uma mensagem | `POST /devtools/ops/dead-letters/{id}/reprocess` | Republica com o mesmo id; o consumer é idempotente, então pedido fora de `PENDING` não chama o ERP. Trava a linha e só a marca depois de publicar: fila fora dá `503 QUEUE_UNAVAILABLE` e ela continua pendente |
| Reprocessar em lote | `POST /devtools/ops/dead-letters/reprocess` com `{ type?, reason?, limit }` | Depois de uma queda (ex.: o banco). Uma transação por mensagem: a que falhar fica pendente e não para as outras |
| Descartar | `POST /devtools/ops/dead-letters/{id}/discard` com `{ note }` | Só marca a linha (`discarded`); para o que reprocessar não conserta, como payload inválido |
| Listar pedidos sem desfecho | `GET /devtools/ops/orders/stuck` | Pedidos incertos com as tentativas esgotadas (`RECONCILIATION_MAX_ATTEMPTS`) |
| Devolver à reconciliação | `POST /devtools/ops/orders/{orderId}/reconciliation/restart` | Zera as tentativas; o job consulta a nota no ERP antes de faturar, como sempre |
| Resolver como `INVOICED` | `POST /devtools/ops/orders/{orderId}/resolve` com `{ status, invoiceId, note? }` | Só muda pedido incerto; quem opera confirmou a nota no ERP |
| Resolver como `FAILED` | o mesmo, com `{ status, note }` | Só muda pedido incerto e devolve o estoque; `note` obrigatória, porque a nota pode existir |

- Nada é apagado: a linha da DLQ resolvida fica com `resolved_at` e `resolution`. Se a mensagem reprocessada
  falhar de novo, ela volta à DLQ como uma linha nova.
- Pedido já com desfecho responde `409 ORDER_NOT_UNCERTAIN`, e mensagem já resolvida responde
  `409 DEAD_LETTER_ALREADY_RESOLVED`, sem mudar nada. Um pedido resolvido à mão fica com `statusReason`
  `manual`. Resolver à mão um pedido que o job ainda tenta é seguro: só um dos dois muda o pedido.
- Toda ação aplicada loga `ops.action` (`warn`) com `action`, `targetType`, `targetId` e `note`.
- O gauge `dead_letter_messages` conta só as mensagens pendentes.
- `OPS_PUBLISH_TIMEOUT_MS` (padrão `2000`) é o prazo para republicar uma mensagem.

## Alertas sugeridos

Os alertas se configuram na plataforma de observabilidade, sobre o JSON que a API escreve no stdout e sobre
o `/metrics`, e não na própria API. Exemplo com o Log Monitor do Datadog:

| Alerta | Query | Condição | O que fazer |
|---|---|---|---|
| Mensagens caindo na DLQ | `@event:queue.dead_lettered` | Acima de N em 5 min | Queda em massa: achar a causa e reprocessar em lote |
| Pedido sem desfecho | `@event:order.reconciliation_exhausted` | Qualquer ocorrência | Confirmar a nota no ERP e resolver o pedido, ou devolvê-lo à reconciliação |
| Mensagem perdida | `@event:queue.dead_letter_failed` (`fatal`) | Qualquer ocorrência | Nem a DLQ gravou: a mensagem existe só no log, que traz o payload inteiro |
| DLQ crescendo | métrica `dead_letter_messages` | Crescendo por 30 min | Mensagens pendentes sem ninguém olhando |

| Loja sem vender | `@event:products.sync_stalled` (`error`) | Qualquer ocorrência | Nenhum sync de produtos com sucesso além da tolerância: o checkout está respondendo `503`. Ver se o ERP voltou (`products.sync_failed` traz o motivo) e se o worker está de pé |
| Espelho ficando velho | métrica `products_sync_age` | Acima de 300 s por 2 min | Aviso antes da tolerância de 15 min: o sync de 1 min falhou cinco vezes seguidas, ou o worker parou |
| Vendido além do saldo do ERP | `@event:stock.oversold` | Qualquer ocorrência | O ERP baixou o saldo abaixo do já reservado: os pedidos a mais vão virar `FAILED` no faturamento. Avisar o atendimento; se for frequente, é caso de safety stock |

O envio (Slack, PagerDuty, webhook) é configurado no próprio monitor.

No `make up-obs`, as quatro primeiras já existem no Grafana (Alerting > Alert rules, pasta `CaseCellShop`), em
[`observability/grafana/alerting/case-cell-shop.yaml`](../observability/grafana/alerting/case-cell-shop.yaml),
sem contact point. As de log rodam no Loki sobre o mesmo `event`. Além delas:

| Alerta | Condição | Por quê |
|---|---|---|
| Outbox parado | `outbox_oldest_pending_age` acima de 30 s por 2 min | O relay publica em menos de 1 s: pedidos criados não chegam ao worker |
| ERP em timeout | Mais de 10% das chamadas ao ERP em `timeout` por 5 min | Cada faturamento em timeout vira `RECONCILING` |
| Pedidos incertos acumulando | `orders_reconciling` acima de 0 por 10 min | A reconciliação resolve em poucos ciclos; parado aí, o ERP está fora há tempo |
| Mensagens na parking queue | `rabbitmq_detailed_queue_messages` da fila `case-cell-shop.worker.parking` acima de 0 | Só com o RabbitMQ: a mensagem esgotou o retry e nem a DLQ do banco a guardou (ver [RabbitMQ e worker em processo próprio](fila-e-worker.md#rabbitmq-e-worker-em-processo-próprio)) |

Os limites são ponto de partida para a carga de demonstração; com tráfego real, calibre pelo histórico.

**Nome de evento é contrato.** Os três eventos acima ficam em `ALERTABLE_LOG_EVENTS`
(`src/shared/observability/log-events.ts`), e um teste fixa os nomes. Renomear um deles quebra o monitor em
silêncio, então exige atualizar esta tabela e marcar o commit com `BREAKING CHANGE`.

**Simplificações:**
- **Rotas só em devtools:** não existem em produção. Em produção, os mesmos use cases ficariam atrás de
  autenticação, com o usuário de cada ação gravado numa tabela de auditoria, e não só no log.
- **Reprocesso abre um trace novo:** a DLQ não guarda o `traceContext` da mensagem; o reprocesso se liga ao
  checkout original pelo `correlationId`.
- **Sem envio de alerta pela API:** um webhook configurável na própria API fica como evolução.
