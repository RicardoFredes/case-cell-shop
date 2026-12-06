# PROMPTS

Abaixo seguem os principais prompts usados no claude code:

## 01 - Setup Inicial e Arquitetura Base

### Objetivo
Estruturar a base de uma aplicação backend em Node.js com TypeScript utilizando arquitetura modular orientada a domínio, sem implementar ainda as regras de negócio ou contratos específicos dos módulos (`orders`, `products`, `checkout`).

### Stack e Ferramentas Obrigatórias
- **Runtime & Gerenciador:** Node.js (última versão LTS, fixada em `.nvmrc`, `engines` e na imagem Docker) + `pnpm` (fixado via `packageManager`) + TypeScript (`strict: true`).
- **Framework HTTP:** Hono (`@hono/node-server`) — consulte a referência em `https://hono.dev/llms.txt`.
- **Documentação API:** `@hono/zod-openapi` + Scalar/Swagger UI configurado no `/docs` (e spec em `/openapi.json`).
- **Banco de Dados & ORM:**
  - **Produção/Dev:** PostgreSQL com driver `pg` (`node-postgres`) + `drizzle-orm` + `drizzle-kit` (migrations).
  - **Testes:** PGlite (`@electric-sql/pglite`) em memória, para rodar os testes de integração rapidamente sem container e com o mesmo schema `pg` do Drizzle e a mesma semântica SQL de produção (transações, update condicional, `FOR UPDATE`).
  - **Sem `DATABASE_URL`:** a aplicação usa PGlite em memória como fallback, para que `pnpm dev` rode sem Docker.
- **Testes:** `vitest` (com suporte a testes unitários e de integração via `app.request()`).
- **Observabilidade & Logs:**
  - OpenTelemetry (`@opentelemetry/sdk-node`, `@opentelemetry/auto-instrumentations-node`, `@opentelemetry/exporter-trace-otlp-http`, `@hono/otel`).
  - Logger estruturado (`pino`) integrado ao `AsyncLocalStorage` para propagar `requestId`, `correlationId` (`x-correlation-id`) e `trace_id`/`span_id`.
- **Infraestrutura Local:** `Dockerfile` multi-stage baseado na imagem oficial do Node LTS em Alpine (usuário non-root) + `docker-compose.yml` com PostgreSQL e Jaeger opcional (profile `observability`), sem que a API falhe ou polua os logs quando ele estiver desligado. `.env.example` lista apenas as variáveis usadas. `Makefile` com atalhos para instalar as dependências, rodar localmente (`make dev`) e subir, derrubar e inspecionar os containers. O `.env` é carregado automaticamente por `pnpm dev` e `pnpm start`.

### Convenções de Arquitetura e Código
- **Paradigma:** Utilizar **classes** para casos de uso (`UseCases`), repositórios (`Repositories`), erros customizados (`AppError`) e `EventBus`, aplicando injeção de dependência via construtor.
- **Isolamento de Módulos:** Cada domínio em `src/modules/` deve expor apenas o necessário através de seu arquivo `index.ts`. Nenhum módulo pode importar arquivos internos de outro módulo.
- **Boundary HTTP:** O `Context` do Hono (`c`) deve ficar restrito à camada `http/`. Use cases não devem conhecer detalhes de HTTP.

### Estrutura de Pastas a Criar
```text
├── Dockerfile
├── Makefile
├── docker-compose.yml
├── drizzle.config.ts
├── vitest.config.ts
├── tsconfig.json
├── package.json
└── src/
    ├── infra/
    │   ├── database/
    │   │   ├── client.ts                # Conexão Pool (pg) + Drizzle (PGlite em teste ou sem DATABASE_URL)
    │   │   ├── schema.ts                # Reexporta schemas dos módulos para o drizzle-kit
    │   │   └── migrations/              # Pasta para migrations geradas
    │   └── telemetry/
    │       ├── instrumentation.ts       # Inicialização do NodeSDK do OpenTelemetry
    │       └── logger.ts                # Logger Pino com mixin de trace_id e correlationId
    │
    ├── shared/
    │   ├── errors/                      # AppError, NotFoundError, ValidationError, UnauthorizedError
    │   ├── events/                      # EventBus interno tipado (in-memory)
    │   └── http/
    │       ├── context/                 # AsyncLocalStorage para requestId e correlationId
    │       └── middlewares/             # request-context, logger, global error-handler
    │
    ├── modules/                         # Criar apenas a estrutura de pastas com placeholders (.gitkeep ou exports vazios)
    │   ├── orders/
    │   │   ├── database/
    │   │   ├── repositories/
    │   │   ├── use-cases/
    │   │   ├── http/
    │   │   └── index.ts
    │   ├── products/
    │   │   ├── database/
    │   │   ├── repositories/
    │   │   ├── use-cases/
    │   │   ├── http/
    │   │   └── index.ts
    │   └── checkout/
    │       ├── database/
    │       ├── repositories/
    │       ├── use-cases/
    │       ├── http/
    │       └── index.ts
    │
    ├── app.ts                           # Instância OpenAPIHono, middlewares globais, rota /health e /docs
    └── server.ts                        # Entrypoint que inicia o @hono/node-server com graceful shutdown
```

### Restrições (O que NÃO fazer nesta etapa)
- **NÃO** crie tabelas, schemas, DTOs, repositórios ou casos de uso reais para `orders`, `products` ou `checkout` ainda. Deixe apenas a estrutura de diretórios pronta.
- **NÃO** utilize `any` no TypeScript.

### Critérios de Conclusão
1. `pnpm install` e `pnpm build` executam sem erros de tipagem.
2. `pnpm test` executa um teste de fumaça (smoke test) validando `GET /health` retornando status `200` com headers `x-request-id` e `x-correlation-id`.
3. `GET /docs` e `GET /openapi.json` respondem corretamente com a especificação OpenAPI inicial.
4. `pnpm dev` sobe sem `DATABASE_URL` (PGlite) e `docker compose up` sobe API + PostgreSQL.
5. `AGENTS.md` reflete a stack e a estrutura deste prompt.
6. `README.md` explica como rodar com Docker (sem precisar de Node na máquina) e localmente.

## 02 - Infraestrutura de Banco de Dados

### Objetivo
Deixar a persistência pronta para os módulos do core (`checkout`, `orders`), sem criar ainda as tabelas de negócio: conexão, migrations, transações e encerramento gracioso, funcionando com PostgreSQL e com PGlite.

### Stack
- `drizzle-orm` + `drizzle-kit` (migrations geradas em `src/infra/database/migrations/`).
- **Com `DATABASE_URL`:** PostgreSQL via `pg` (`Pool`), com `connectionTimeoutMillis`, `statement_timeout` e tamanho de pool configuráveis em `config.ts`.
- **Sem `DATABASE_URL`:** PGlite em memória (dev sem Docker e testes).

### Requisitos
1. `src/infra/database/client.ts` expõe `createDatabase(config)`, que devolve a instância Drizzle e uma função `close()`. Os dois drivers devem ser intercambiáveis para o resto do código (mesmo tipo Drizzle `pg`), sem `any`.
2. As migrations são aplicadas no boot (`server.ts`) e na criação do banco de teste. Uma migration inicial vazia/base valida o pipeline.
3. `drizzle.config.ts` aponta para `src/infra/database/schema.ts` (que reexporta os schemas dos módulos, vazio por enquanto).
4. Scripts `pnpm db:generate` (drizzle-kit generate) e `pnpm db:migrate`.
5. Rota `GET /ready` (readiness): executa `select 1` com timeout e responde `200` ou `503` em Problem Details. `GET /health` continua sendo só liveness.
6. Graceful shutdown fecha o servidor HTTP e depois o banco.
7. Logs com `event` para conexão, migrations aplicadas e falhas.

### Testes (escritos antes, comentados)
- `createDatabase` sem `DATABASE_URL` sobe PGlite e aplica as migrations.
- Transação com erro faz rollback; transação sem erro faz commit.
- `GET /ready` responde `200` com banco ok e `503` com banco indisponível (fechado).
- Helper de teste `createTestDatabase()` (PGlite isolado por teste/arquivo).

### Restrições
- **NÃO** criar tabelas de produtos, estoque, pedidos ou outbox (entram nos passos dos módulos).
- **NÃO** usar `any`.
- Todo I/O com timeout.

### Critérios de Conclusão
1. `pnpm typecheck`, `pnpm lint` e `pnpm test` passam.
2. `make dev` sobe sem `DATABASE_URL` (PGlite) e `make up` sobe com PostgreSQL, ambos com `GET /ready` respondendo `200`.

## 03 - Padronização de Contratos de Resposta HTTP (Responses & Errors)

Implemente uma camada compartilhada de padronização de respostas e erros HTTP utilizando `@hono/zod-openapi` para garantir consistência em todos os endpoints da API e facilitar o consumo pelo frontend.

As rotas seguem exatamente os caminhos do desafio, **sem prefixo de versão** (`/v1`): `GET /products`, `POST /checkout`, `GET /orders/{orderId}/status`.

### 1. Regras de Contrato de Resposta

`data` é **sempre um objeto**, nunca um array na raiz, para que o contrato possa evoluir sem quebrar clientes.

1. **Recurso Único (`200 OK`, `201 Created`):**
   ```json
   {
     "data": { ... },
     "meta": { "requestId": "0f8e5c0e-..." }
   }
   ```

2. **Listagens Paginadas (`200 OK`):** os itens ficam em `data.items`, e a paginação em `meta.pagination`:
   ```json
   {
     "data": { "items": [ ... ] },
     "meta": {
       "requestId": "0f8e5c0e-...",
       "pagination": {
         "page": 1,
         "limit": 20,
         "totalItems": 142,
         "totalPages": 8,
         "hasNextPage": true,
         "hasPreviousPage": false
       }
     }
   }
   ```
   - Crie um schema reutilizável de query params para paginação (`PaginationQuerySchema`) aceitando `page` (default `1`, min `1`) e `limit` (default `20`, min `1`, max `100`) com coerção de string para número (`z.coerce.number()`).

3. **Processamento Assíncrono (`202 Accepted`):** mesmo envelope do recurso único, com o header `Location` apontando para onde acompanhar o processamento (ex.: `POST /checkout` → `Location: /orders/{orderId}/status`):
   ```json
   {
     "data": { "orderId": "...", "status": "PENDING" },
     "meta": { "requestId": "0f8e5c0e-..." }
   }
   ```

4. **Exclusões / Ações sem retorno (`204 No Content`):** corpo vazio, sem JSON.

5. **Health check:** `GET /health` **não** usa envelope; é consumido por infraestrutura (Docker, orquestrador), que só olha o status HTTP.

6. **Respostas de Erro (RFC 9457 - Problem Details for HTTP APIs):**
   Todos os erros (`4xx` e `5xx`) retornam `Content-Type: application/problem+json`:
   ```json
   {
     "type": "tag:casecellshop.dev,2026:problem:validation-error",
     "title": "Validation Error",
     "status": 422,
     "detail": "Um ou mais campos são inválidos.",
     "instance": "/checkout",
     "code": "VALIDATION_ERROR",
     "requestId": "0f8e5c0e-...",
     "correlationId": "4bf92f3577b34da6a3ce929d0e0e4736",
     "errors": [
       { "field": "items.0.quantity", "message": "Deve ser maior que 0" }
     ]
   }
   ```
   - **`type`, como a RFC sugere:**
     - Erros sem semântica além do status HTTP (rota inexistente, erro inesperado, `HTTPException`) usam `about:blank`, e o `title` é a frase padrão do status (ex.: `Not Found`).
     - Erros de domínio têm um `type` próprio e estável por problema. Como não teremos uma página de documentação publicada para cada tipo, use **tag URIs** (RFC 4151), forma que a RFC 9457 indica para identificadores não resolvíveis: `tag:casecellshop.dev,2026:problem:<slug>`. Cada `type` de domínio tem `title` fixo.
   - **`code`** (extensão): código estável legível por máquina (`VALIDATION_ERROR`, `NOT_FOUND`, `OUT_OF_STOCK`...), que o frontend usa para decidir o comportamento; `title` e `detail` são para humanos.
   - **`errors`** é opcional e aparece apenas em erros de validação, com `field` no formato de caminho com pontos (`items.0.quantity`).
   - **Status de validação:** payload/query/params que não passam no schema → `422`; JSON malformado (corpo ilegível) → `400`.

### 2. Identificadores (alinhados ao OpenTelemetry)

- **`requestId`** (`x-request-id`): UUID gerado por requisição neste serviço (ou o recebido do cliente, se válido). Identifica uma requisição em um serviço.
- **`correlationId`** (`x-correlation-id`): identifica a jornada entre serviços. Ordem de escolha:
  1. o `x-correlation-id` válido recebido do cliente;
  2. o **`trace_id`** do span ativo do OpenTelemetry (32 caracteres hex, W3C Trace Context), para que o id devolvido ao cliente leve direto ao trace no Jaeger/Datadog;
  3. o `requestId`, quando não houver tracing ativo (ex.: testes, OTel desligado).
- Logs continuam trazendo `requestId`, `correlationId` e, quando houver tracing, `trace_id` e `span_id`.

### 3. Arquivos a Criar / Atualizar em `src/shared/http/`

- **`src/shared/http/schemas/envelope.schema.ts`**:
  - `PaginationQuerySchema`: validação de `page` e `limit` para rotas `GET` de listagem.
  - `PaginationMetaSchema`: schema Zod para os dados de paginação.
  - `createSingleResponseSchema(dataSchema)`: envolve um schema de objeto em `{ data, meta }`.
  - `createPaginatedResponseSchema(itemSchema)`: envolve listas em `{ data: { items: T[] }, meta: { requestId, pagination } }`.

- **`src/shared/http/schemas/problem-details.schema.ts`**: mover para cá o `ProblemDetailsSchema` que hoje está em `src/shared/http/problem-details.ts`, acrescentando `correlationId` e `errors` como array de `{ field, message }`. Usado para documentar `400`, `404`, `409`, `422` e `500` nas rotas.

- **`src/shared/http/helpers/response.helper.ts`**:
  - Funções utilitárias tipadas `HttpResponse.ok(c, data)`, `HttpResponse.created(c, data)`, `HttpResponse.accepted(c, data, location)`, `HttpResponse.paginated(c, { items, page, limit, totalItems })` e `HttpResponse.noContent(c)`, que extraem o `requestId` do contexto da requisição e calculam `totalPages`, `hasNextPage` e `hasPreviousPage`.

- **`src/shared/errors/`**: adicionar `ConflictError` (`409`), usado para conflitos como estoque insuficiente e reuso de `Idempotency-Key` com payload diferente. Cada erro de domínio declara seu `type` (tag URI) e `title`.

- **`src/shared/http/middlewares/error-handler.ts`**:
  - Atualizar o `globalErrorHandler` e o `defaultHook` do `OpenAPIHono` para:
    1. Erros de validação do Zod → `422` com `errors: [{ field, message }]`; JSON malformado → `400`.
    2. Erros de domínio (`AppError` e subclasses como `NotFoundError`, `ConflictError`) → seus status HTTP, com `type`/`title` próprios.
    3. Erros inesperados → logar o stack trace completo via `logger.error` e retornar `500` sem vazar detalhes internos (em nenhum ambiente).

### 4. Critérios de Aceite
- Todas as rotas futuras nos módulos (`orders`, `products`, `checkout`) devem obrigatoriamente usar `createSingleResponseSchema`, `createPaginatedResponseSchema` e `ProblemDetailsSchema` na definição OpenAPI.
- Testes no Vitest (escritos antes, comentados, e descomentados conforme a implementação) cobrindo:
  1. Cálculo de paginação (`totalPages`, `hasNextPage`, `hasPreviousPage`), inclusive lista vazia e última página.
  2. Envelopes de `200`, `201`, `202` (com `Location`) e `204`.
  3. RFC 9457: `422` com `errors` por campo, `400` para JSON malformado, `404` (`about:blank`), `409` com `type` de domínio e `500` sem vazar detalhes.
  4. `correlationId` usando o recebido do cliente e, na ausência dele, o `requestId` (o caso do `trace_id` é testado no passo de OpenTelemetry).
  5. `GET /health` sem envelope.
