# 03 - Padronização de Contratos de Resposta HTTP (Responses & Errors)

Implemente uma camada compartilhada de padronização de respostas e erros HTTP utilizando `@hono/zod-openapi` para garantir consistência em todos os endpoints da API e facilitar o consumo pelo frontend.

As rotas seguem exatamente os caminhos do desafio, **sem prefixo de versão** (`/v1`): `GET /products`, `POST /checkout`, `GET /orders/{orderId}/status`.

## 1. Regras de Contrato de Resposta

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

## 2. Identificadores (alinhados ao OpenTelemetry)

- **`requestId`** (`x-request-id`): UUID gerado por requisição neste serviço (ou o recebido do cliente, se válido). Identifica uma requisição em um serviço.
- **`correlationId`** (`x-correlation-id`): identifica a jornada entre serviços. Ordem de escolha:
  1. o `x-correlation-id` válido recebido do cliente;
  2. o **`trace_id`** do span ativo do OpenTelemetry (32 caracteres hex, W3C Trace Context), para que o id devolvido ao cliente leve direto ao trace no Jaeger/Datadog;
  3. o `requestId`, quando não houver tracing ativo (ex.: testes, OTel desligado).
- Logs continuam trazendo `requestId`, `correlationId` e, quando houver tracing, `trace_id` e `span_id`.

## 3. Arquivos a Criar / Atualizar em `src/shared/http/`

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

## 4. Critérios de Aceite
- Todas as rotas futuras nos módulos (`orders`, `products`, `checkout`) devem obrigatoriamente usar `createSingleResponseSchema`, `createPaginatedResponseSchema` e `ProblemDetailsSchema` na definição OpenAPI.
- Testes no Vitest (escritos antes, comentados, e descomentados conforme a implementação) cobrindo:
  1. Cálculo de paginação (`totalPages`, `hasNextPage`, `hasPreviousPage`), inclusive lista vazia e última página.
  2. Envelopes de `200`, `201`, `202` (com `Location`) e `204`.
  3. RFC 9457: `422` com `errors` por campo, `400` para JSON malformado, `404` (`about:blank`), `409` com `type` de domínio e `500` sem vazar detalhes.
  4. `correlationId` usando o recebido do cliente e, na ausência dele, o `requestId` (o caso do `trace_id` é testado no passo de OpenTelemetry).
  5. `GET /health` sem envelope.
