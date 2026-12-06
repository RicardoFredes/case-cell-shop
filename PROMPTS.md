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
