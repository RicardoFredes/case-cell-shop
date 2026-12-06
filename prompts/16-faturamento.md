# 16 - Faturamento: o worker fatura o pedido no ERP

## Objetivo
O worker de `order.placed` (passo 15) passa a faturar o pedido no ERP e a mudar o status do pedido.

O ERP é um sistema legado que não podemos alterar, e a chamada a `createInvoice` é lenta. Ela tem três
desfechos, e esta API reage a cada um:
- **sucesso:** a nota foi emitida → `INVOICED`;
- **rejeição na validação do pedido:** resposta definitiva, nada foi emitido → `FAILED`, e o estoque
  reservado volta;
- **timeout ou erro técnico:** resultado incerto, a nota pode ter sido emitida → `RECONCILING`, que a
  reconciliação (passo 19) resolve.

O ERP não deduplica chamadas. Toda garantia fica nesta API: **no máximo uma chamada ao ERP por pedido**.

**Pré-requisitos:**
- passo 15: relay, fila e `HandleOrderPlacedUseCase`;
- passo 13: status do pedido;
- passo 10: reserva atômica.

## Escopo
- `createInvoice` no contrato do ERP e no `FakeErpService`.
- A reivindicação do faturamento e as transições do pedido no repositório.
- O faturamento no consumidor.
- Uma forma de simular o andamento do pedido em desenvolvimento.
- Fica de fora:
  - lentidão e falhas simuladas no ERP (passo 17);
  - retry com backoff e DLQ (passo 18);
  - o job que resolve `RECONCILING` (passo 19).

  Até lá, o pedido em `RECONCILING` fica parado, e o README documenta isso.

## Requisitos

### 1. Contrato do ERP (`src/infra/erp/`)
```ts
export type ErpInvoiceRequest = {
  orderId: string;
  items: { productId: string; quantity: number; unitPriceCents: number }[];
  totalCents: number;
  currency: 'BRL';
};
export type ErpInvoice = { invoiceId: string };

interface ErpService {
  // ...
  createInvoice(request: ErpInvoiceRequest, options?: ErpCallOptions): Promise<ErpInvoice>;
}
```
- **`ErpInvoiceRejectedError`** (com `reason`): o ERP validou o pedido e o rejeitou. É uma resposta
  definitiva: repetir dá o mesmo resultado. Qualquer outro erro, e também o timeout, é técnico.
- **`FakeErpService.createInvoice`:** valida o pedido e, se ele for válido, registra a chamada e devolve
  um `invoiceId` novo. A validação é só de dados, sem regra de negócio:
  - pelo menos um item;
  - todo `productId` existe no catálogo do fake;
  - `totalCents` igual à soma de `quantity × unitPriceCents`.

  Pedido inválido → `ErpInvoiceRejectedError`, com o motivo, sem registrar nota.
  - Respeita o `signal`, como os outros métodos.
  - Expõe as notas emitidas (método só do fake), para os testes contarem as chamadas.
- Se o `UnstableErpService` (passo 17) já existir, ele ganha o repasse de `createInvoice`.
- **Tradutor da resposta do ERP** (`src/infra/erp/erp-invoice.translator.ts`): não conhecemos a
  implementação do ERP nem garantimos o formato do que ele devolve. A resposta bruta passa por um tradutor
  antes de sair do adaptador, e o resto da API só vê os tipos acima:
  - sucesso: valida a resposta com zod e devolve `ErpInvoice`;
  - rejeição: devolve `ErpInvoiceRejectedError` com um `reason` nosso, estável e curto (ex.:
    `erp_rejected`), e guarda a mensagem original do ERP no erro só para log;
  - resposta fora do formato esperado: erro técnico, porque não dá para saber se a nota foi emitida (vira
    `RECONCILING` no consumidor, item 3).
  - O fake devolve a resposta no formato bruto e usa o mesmo tradutor, para que o caminho seja o mesmo de
    um ERP real.

### 2. Repositório (`orders`): reivindicar antes de chamar o ERP
- **`claimInvoicing(orderId): Promise<boolean>`:**
  `UPDATE orders SET invoicing_started_at = now() WHERE id = ? AND status = 'PENDING' AND
  invoicing_started_at IS NULL`. Devolve se reivindicou.
  - É commitada **antes** da chamada ao ERP.
  - Só quem reivindica chama o ERP. Entrega repetida, simultânea ou depois de uma queda, encontra a
    reivindicação e não chama de novo.
- **Transições**, todas condicionais (só mudam um pedido `PENDING`) e devolvendo se mudaram:
  - `markInvoiced(orderId, invoiceId)`: `PENDING → INVOICED` e grava `invoice_id`.
  - `markReconciling(orderId, reason)`: `PENDING → RECONCILING` e grava o motivo em `status_reason`. O
    estoque continua reservado, porque a nota pode ter sido emitida.
  - `markFailed(orderId, reason)`: `PENDING → FAILED` e grava o motivo em `status_reason`. Na mesma
    transação, e só se a linha mudou, devolve ao `product_stock` a quantidade de cada item, em ordem de
    `productId` (a mesma ordem de lock da reserva). A devolução acontece uma vez só, mesmo com chamadas
    simultâneas.
    - Usado pelo worker na rejeição do ERP e pela rota de devtools (item 5). A DLQ (18) e a reconciliação (19)
      vão usar quando concluírem que o pedido não será faturado.
- **Banco:** `orders` ganha `invoicing_started_at timestamptz null`, `invoice_id text null` e
  `status_reason text null`, na migration `0005`.

### 3. Faturamento no consumidor (`HandleOrderPlacedUseCase`)
Depois das checagens do passo 15 (evento válido, pedido existe e está `PENDING`):
1. **`claimInvoicing`.** Se devolver `false`, outra entrega já reivindicou: log `order_event.duplicate`
   e fim, **sem chamar o ERP**.
2. **`erp.createInvoice`**, com o `orderId`, os itens e o total do evento, com timeout
   (`ERP_INVOICE_TIMEOUT_MS`, padrão 3000 ms) e o `signal` repassado.
3. **Sucesso:** `markInvoiced` e log `order.invoiced` (`info`, com `orderId` e `invoiceId`).
4. **`ErpInvoiceRejectedError`:** `markFailed` com o `reason` traduzido e log `order.invoice_rejected`
   (`warn`, com `orderId`, `reason` e a mensagem original do ERP). O estoque volta.
5. **Timeout ou erro técnico:** `markReconciling` e log `order.invoice_uncertain` (`warn`, com
   `reason: 'timeout' | 'error'` e o erro).
   - Não relança: chamar o ERP de novo poderia faturar duas vezes.
   - Timeout não é falha (regra 5): o pedido nunca vai para `FAILED` por isso.
- **Queda entre a reivindicação e a resposta do ERP:** o pedido fica `PENDING` com
  `invoicing_started_at` preenchido, e nenhuma entrega chama o ERP de novo. A reconciliação (19) também
  trata esses pedidos. O README documenta a lacuna até lá.
- O caso de uso recebe `erp: Pick<ErpService, 'createInvoice'>` e `erpTimeoutMs`, montados em
  `composition/use-cases.ts`. `ERP_INVOICE_TIMEOUT_MS` vai em `config.ts` e `.env.example`.

### 4. Status do pedido
- `GET /orders/{orderId}/status` passa a mostrar `INVOICED`, `RECONCILING` e `FAILED`, sem mudança no
  contrato, que já declara os quatro status.
- `invoiceId` e `statusReason` **não** entram na resposta, para não expor detalhes internos ao cliente.
  - Ressalva: os dois vêm do ERP, cuja implementação não conhecemos. Por isso o banco só grava o que passou
    pelo tradutor (item 1): o `invoice_id` validado e o `reason` nosso, nunca a mensagem bruta do ERP. Se
    um dia o status mostrar algum deles, a resposta expõe o valor traduzido, e o contrato da API não muda
    quando o ERP mudar.

### 5. Simular o andamento em desenvolvimento
Com o worker rodando, o pedido sai de `PENDING` em menos de 1 segundo, o que dificulta acompanhar e testar
cada caminho à mão.
- **Segurar o pedido em `PENDING`:** `OUTBOX_POLL_INTERVAL_MS=60000` (já existe) faz o relay demorar a
  publicar, e o pedido fica `PENDING` tempo suficiente para acompanhar no status e no banco ou para forçar
  um desfecho.
- **`PUT /devtools/orders/{orderId}/status`**, com corpo `{ "status": "INVOICED" | "RECONCILING" | "FAILED" }`.
  Aplica a **mesma** transição do repositório (item 2), não um `UPDATE` livre, que deixaria o banco
  inconsistente:
  - `FAILED` devolve o estoque;
  - `INVOICED` grava um `invoice_id` simulado (`devtools-<uuid>`);
  - o motivo gravado é `devtools`.
- Respostas da rota:
  - `200` com o status novo;
  - `409 ORDER_NOT_PENDING` para pedido fora de `PENDING`;
  - `404 ORDER_NOT_FOUND` para pedido inexistente.
- O worker que chegar depois encontra o pedido fora de `PENDING` e não chama o ERP.
- A rota só é registrada fora de produção (`NODE_ENV !== 'production'`) e aparece no OpenAPI com a tag
  `devtools`.

## Testes
Seguem a skill `.claude/skills/testing/SKILL.md`: escritos comentados primeiro e revisados antes da
implementação.

**Unidade** (`handle-order-placed.use-case.spec.ts`):
- `claimInvoicing` devolve `false` → `order_event.duplicate` e o ERP **não** é chamado.
- ERP rejeita → `markFailed` com o motivo e `order.invoice_rejected`; `markInvoiced` não é chamado.
- ERP passa do prazo → `markReconciling`, `order.invoice_uncertain` com `reason: 'timeout'`, `signal`
  abortado, sem relançar.
- ERP com erro técnico → `markReconciling` e `order.invoice_uncertain` com `reason: 'error'`.
- Caminho feliz: `createInvoice` recebe o `orderId`, os itens e o total do evento; `markInvoiced` recebe
  o `invoiceId`; log `order.invoiced`.

**Unidade** (`fake-erp.service.spec.ts`):
- Pedido sem itens, com produto desconhecido ou com total que não bate → `ErpInvoiceRejectedError` com o
  motivo, e nenhuma nota registrada.
- Cada chamada válida devolve um `invoiceId` novo e fica registrada.
- O mesmo `orderId` duas vezes gera duas notas: o fake reproduz o risco de o ERP não deduplicar. Quem
  impede a duplicação é a API (reivindicação, testada no consumidor e na concorrência), não o ERP.
- `signal` já abortado → rejeita.

**Unidade** (`erp-invoice.translator.spec.ts`):
- Resposta de rejeição → `ErpInvoiceRejectedError` com o `reason` nosso e a mensagem original do ERP.
- Resposta fora do formato (sem `invoiceId`, tipo errado) → erro técnico, não rejeição.
- Resposta válida → `ErpInvoice`.

**Repositório** (`order.repository.test.ts`, PGlite):
- `claimInvoicing` duas vezes → só a primeira devolve `true`.
- `markFailed` devolve o estoque de cada item e grava o motivo; a segunda chamada devolve `false` e não
  devolve de novo.
- `markInvoiced` e `markReconciling` num pedido fora de `PENDING` → `false`, nada muda.

**Concorrência** (PGlite e PostgreSQL):
- Cinco execuções simultâneas do consumidor para o mesmo evento → **uma** chamada ao ERP, pedido
  `INVOICED`, um `order.invoiced`.
- Duas chamadas simultâneas de `markFailed` → estoque devolvido uma vez só.

**Fluxo HTTP:**
- Checkout, relay e worker → `GET /orders/{id}/status` responde `INVOICED`, sem `Retry-After`.
- ERP que rejeita → `FAILED`, sem `Retry-After`, e o estoque volta ao saldo de antes do checkout.
- ERP que falha → `RECONCILING`, com `Retry-After`, e o estoque continua reservado.
- `PUT /devtools/orders/{id}/status`:
  - `FAILED` devolve o estoque;
  - um pedido já `INVOICED` → `409 ORDER_NOT_PENDING`;
  - a rota não existe com `NODE_ENV=production`.

## Restrições
- **NÃO** chamar o ERP sem reivindicar antes, nem chamar de novo um pedido já reivindicado.
- **NÃO** pôr regra de negócio no ERP fake: ele só valida os dados do pedido, registra e responde.
- **NÃO** marcar `FAILED` por timeout ou erro técnico (regra 5): só pela rejeição do ERP.
- **NÃO** fazer retry dentro do consumidor.
- **NÃO** devolver estoque fora da transação que muda o status para `FAILED`.
- **NÃO** registrar as rotas `/devtools` em produção.
- **NÃO** usar `any`.

## Critérios de Conclusão
1. `pnpm typecheck`, `pnpm lint` e `pnpm test` passam, também com `TEST_DATABASE_URL`.
2. README:
   - a seção "Fila e worker" ganha o faturamento: a reivindicação antes da chamada (no máximo uma
     chamada ao ERP por pedido) e os três desfechos (`INVOICED`, `FAILED` com devolução do estoque,
     `RECONCILING`);
   - a seção explica como simular o andamento (`OUTBOX_POLL_INTERVAL_MS` e `PUT /devtools/...`);
   - a lista de simplificações cita o pedido parado em `RECONCILING` ou reivindicado até o passo 19.
3. Com `make dev`, um checkout mostra `INVOICED` no status em menos de 1 segundo. Com
   `OUTBOX_POLL_INTERVAL_MS=60000`, o pedido fica `PENDING`, e o `PUT /devtools/...` faz cada um dos três
   desfechos aparecer no status.
