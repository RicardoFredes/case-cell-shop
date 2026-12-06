# 17 - ERP Instável

## Objetivo
Fazer o ERP fake se comportar como o ERP legado do desafio: lento, às vezes fora do ar e às vezes sem
responder. Hoje o `FakeErpService` responde em menos de 1 ms e nunca falha, então os caminhos de falha
(timeout, `503`, fallback do cache, `RECONCILING`) só aparecem com dublês nos testes. Com este passo,
eles aparecem também rodando a API.

Feito como **decorator**: `UnstableErpService implements ErpService` envolve qualquer `ErpService` e
injeta as falhas. O `FakeErpService` e os use cases não mudam. As falhas são controladas só com a API no
ar, pela rota `/devtools/erp/faults` (com cenários prontos), que existe só fora de produção. Sem variável
de ambiente: a API sempre sobe com o ERP saudável.

**Pré-requisito:** passo 15 concluído. Roda em paralelo com o 16 (Faturamento), da outra sessão.

## Escopo
- `UnstableErpService`, erro `ErpUnavailableError`, rota de devtools com cenários, montagem no
  composition root e testes.
- Fica de fora: retry (passo 18), reconciliação (passo 19) e rejeição simulada da fatura
  (o caminho `FAILED` já é exercitado pelo `PUT /devtools/orders/{orderId}/status` do 16).

## Requisitos

### 1. `UnstableErpService` (`src/infra/erp/unstable-erp.service.ts`)
- `class UnstableErpService implements ErpService`, com `{ inner, faults, logger, random?, sleep? }` pelo
  construtor; `random` e `sleep` injetados deixam os testes determinísticos.
- `faults` é um `ErpFaultSettings` (mesmo arquivo): guarda a configuração atual, com `current()`,
  `update(faults)` e `reset()`. O decorator lê `current()` a cada chamada, então a mudança vale na hora,
  inclusive para o worker, que roda no mesmo processo.
- Só nas operações listadas em `operations` (padrão: todas); as outras passam direto para o `inner`.
- Em toda chamada afetada, nesta ordem:
  1. **Latência:** espera `latencyMs` mais um jitter uniforme entre 0 e `latencyJitterMs`.
  2. **Escolha da falha** (um `random()` por chamada, faixas acumuladas):
     - `failureRate`: rejeita com `ErpUnavailableError`, como um `503` do ERP real;
     - `hangRate`: não responde nunca (só termina quando o `signal` aborta): é o timeout;
     - `lostResponseRate`: chama o `inner` (o efeito acontece) e depois não responde. Para leitura é igual
       ao timeout; para o `createInvoice` do 16, é o cenário em que a fatura foi criada e a loja não sabe,
       que o passo 19 resolve;
     - senão, chama o `inner` e devolve a resposta.
- **Respeita o `signal`:** abortar durante a latência ou a espera rejeita na hora com o motivo do abort,
  sem chamar o `inner` e sem deixar timer pendente. Todo chamador já passa o `signal` do `withTimeout`.
- Log `debug` `erp.fault_injected` com `operation` e `fault` (`failure`, `hang` ou `lost_response`), para
  o teste manual mostrar qual falha saiu.
- Cobre as três operações do contrato: `listProducts`, `getProductsByIds` e o `createInvoice` que o
  passo 16 acrescentou.

### 2. Erro (`src/infra/erp/errors.ts`)
- `ErpUnavailableError`, acrescentado ao `errors.ts` que o passo 16 criou (junto do
  `ErpInvoiceRejectedError` e do `ErpInvalidResponseError`): o ERP respondeu com falha. Diferente de `TimeoutError`: aqui o ERP disse que
  falhou; no timeout, o estado é incerto. O nome é combinado com a outra sessão, que pode usá-lo no 16.

### 3. Configuração de falhas
| Campo | Padrão | O que faz |
|---|---|---|
| `latencyMs` | `0` | Latência fixa de cada chamada |
| `latencyJitterMs` | `0` | Latência extra aleatória (jitter) entre 0 e este valor |
| `failureRate` | `0` | Fração das chamadas que falham (0 a 1) |
| `hangRate` | `0` | Fração das chamadas que nunca respondem |
| `lostResponseRate` | `0` | Fração das chamadas que executam e não respondem |
| `operations` | todas | Operações afetadas (`listProducts`, `getProductsByIds`, `createInvoice`) |

- Validada pelo schema zod da rota: cada taxa entre 0 e 1, soma das três até 1, operações do contrato.

### 4. Rota de devtools (`src/infra/erp/http/`)
Arquivos separados como nos módulos (`erp-faults.schema.ts`, `erp-faults.openapi.ts`,
`erp-faults.routes.ts`), prefixo `/devtools` e tag `devtools` no OpenAPI. É registrada no bloco
`if (devtools)` do `app.ts` (criado no passo 16, `devtools` falso em produção), então não existe em produção.

| Rota | O que faz |
|---|---|
| `GET /devtools/erp/faults` | Configuração atual |
| `PUT /devtools/erp/faults` | Troca a configuração inteira; `422` se inválida |
| `PUT /devtools/erp/faults/scenarios/{scenario}` | Aplica um cenário pronto; `404` para cenário desconhecido |
| `DELETE /devtools/erp/faults` | Volta ao ERP saudável (tudo em `0`) |

- Todas respondem `200` com a configuração resultante (o `DELETE` também, para o cliente ver o estado).
- Cada mudança loga `erp.faults_changed` (`warn`) com a configuração nova.
- A configuração vale só para a instância que recebeu a request (estado em memória): suficiente para dev.

**Cenários prontos** (`src/infra/erp/erp-fault-scenarios.ts`):

| Cenário | Configuração | O que demonstra |
|---|---|---|
| `healthy` | tudo em `0` | Base de comparação |
| `slow` | latência 800 ms + jitter 400 ms | Ganho do cache no `Server-Timing`; stale-while-revalidate respondendo rápido |
| `down` | falha 100% | Vitrine em `stale-if-error` ou `503` com `Retry-After`; checkout `503` sem reservar estoque |
| `no-response` | hang 100% | Os timeouts: nenhuma request fica pendurada |
| `flaky` | falha 20%, hang 10%, latência 200 ms | Mistura realista: backoff do cache e, depois, o retry do 18 |
| `slow-invoicing` | latência 5 s só no `createInvoice` | Pedido `PENDING` visível no status, vitrine normal |
| `invoice-down` | falha 100% só no `createInvoice` | `RECONCILING` por erro do ERP |
| `invoice-lost-response` | resposta perdida 100% só no `createInvoice` | A fatura existe no ERP e a loja não sabe: `RECONCILING` (16) e confirmação (19) |

### 5. Montagem
- `composition/infra.ts`: fora de produção, o `FakeErpService` vai sempre dentro do `UnstableErpService`
  (saudável, ele só repassa), para a rota poder ligar as falhas sem restart. Em produção, o ERP entra
  direto, sem decorator.
- `Infra` expõe o `ErpFaultSettings` (só fora de produção) para o `app.ts` registrar a rota.
- O comentário "TODO: simulate latency, timeouts and errors" do `FakeErpService` sai: o decorator resolve.

## Testes
Seguindo a skill `testing`; `random` e `sleep` injetados, fake timers para a espera.

**`UnstableErpService`, unit test** (`src/infra/erp/unstable-erp.service.spec.ts`):
- Dependency failures:
  - `random` na faixa de `failureRate`: rejeita com `ErpUnavailableError` sem chamar o `inner`.
  - Faixa de `hangRate`: só termina quando o `signal` aborta, sem chamar o `inner`.
  - Faixa de `lostResponseRate`: chama o `inner` uma vez e só termina com o abort.
- Edge cases:
  - Operação fora de `operations` passa direto, sem latência nem falha.
  - Abortar durante a latência rejeita na hora, não chama o `inner` e não deixa timer pendente.
- Happy path:
  - Saudável: devolve a resposta do `inner`, depois da latência mais o jitter (`random` fixo).

**Rota de devtools, integration test** (`test/erp/erp-faults-devtools.test.ts`):
- Invalid input: `PUT` com taxa acima de 1, soma acima de 1 ou operação desconhecida: `422`.
- Business rules: cenário desconhecido: `404`.
- Edge cases: sem `devtools` (produção), as rotas respondem `404`.
- Happy path:
  - `PUT .../scenarios/down` e depois `GET /products` sem cache: `503`; `DELETE` e de novo: `200`.
  - `PUT` com uma configuração e `GET` devolve a mesma.

**Composition root** (`test/composition/infra.test.ts`): fora de produção, o ERP é o
`UnstableErpService` e há `ErpFaultSettings`; em produção, o ERP é o `FakeErpService` e não há
`ErpFaultSettings`.

## Restrições
- **NÃO** mudar o `FakeErpService` (além do comentário), o contrato `ErpService` nem os use cases.
- **NÃO** usar `Math.random` ou `setTimeout` direto: `random` e `sleep` pelo construtor.
- **NÃO** deixar timer ou promise pendentes depois do abort.
- **NÃO** ligar falha nenhuma por padrão: a API sobe com o ERP saudável, como hoje.
- **NÃO** registrar `/devtools/erp/faults` em produção.

## Critérios de Conclusão
1. `pnpm typecheck`, `pnpm lint` e `pnpm test` passam.
2. Com o cenário `slow`, o `Server-Timing` da vitrine mostra `erp;dur` perto de 800 no `miss` e `0`
   no `hit`.
3. Com o cenário `down` e o catálogo no cache, a vitrine responde `200` com
   `Cache-Status: ...; detail=stale-if-error`.
4. Depois de um restart, o ERP volta saudável (`GET /devtools/erp/faults` com tudo em `0`).
