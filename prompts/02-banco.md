# 02 - Infraestrutura de Banco de Dados

## Objetivo
Deixar a persistência pronta para os módulos do core (`checkout`, `orders`), sem criar ainda as tabelas de negócio: conexão, migrations, transações e encerramento gracioso, funcionando com PostgreSQL e com PGlite.

## Stack
- `drizzle-orm` + `drizzle-kit` (migrations geradas em `src/infra/database/migrations/`).
- **Com `DATABASE_URL`:** PostgreSQL via `pg` (`Pool`), com `connectionTimeoutMillis`, `statement_timeout` e tamanho de pool configuráveis em `config.ts`.
- **Sem `DATABASE_URL`:** PGlite em memória (dev sem Docker e testes).

## Requisitos
1. `src/infra/database/client.ts` expõe `createDatabase(config)`, que devolve a instância Drizzle e uma função `close()`. Os dois drivers devem ser intercambiáveis para o resto do código (mesmo tipo Drizzle `pg`), sem `any`.
2. As migrations são aplicadas no boot (`server.ts`) e na criação do banco de teste. Uma migration inicial vazia/base valida o pipeline.
3. `drizzle.config.ts` aponta para `src/infra/database/schema.ts` (que reexporta os schemas dos módulos, vazio por enquanto).
4. Scripts `pnpm db:generate` (drizzle-kit generate), `pnpm db:migrate` e `pnpm db:studio` (drizzle-kit studio, para inspecionar os dados no dev). O `drizzle.config.ts` lê `DATABASE_URL` do `.env`, e o `.env.example` ganha a linha **comentada** `# DATABASE_URL=postgres://postgres:postgres@localhost:5432/app_db` (Postgres do compose visto do host; comentada para o `make dev` continuar em PGlite por padrão). Studio só funciona com Postgres real, não com PGlite em memória (documentar no README).
5. Rota `GET /ready` (readiness): executa `select 1` com timeout e responde `200` ou `503` em Problem Details. `GET /health` continua sendo só liveness.
6. Graceful shutdown fecha o servidor HTTP e depois o banco.
7. Logs com `event` para conexão, migrations aplicadas e falhas.

## Testes (escritos antes, comentados)
- `createDatabase` sem `DATABASE_URL` sobe PGlite e aplica as migrations.
- Transação com erro faz rollback; transação sem erro faz commit.
- `GET /ready` responde `200` com banco ok e `503` com banco indisponível (fechado).
- Helper de teste `createTestDatabase()` (PGlite isolado por teste/arquivo).

## Restrições
- **NÃO** criar tabelas de produtos, estoque, pedidos ou outbox (entram nos passos dos módulos).
- **NÃO** usar `any`.
- Todo I/O com timeout.

## Critérios de Conclusão
1. `pnpm typecheck`, `pnpm lint` e `pnpm test` passam.
2. `make dev` sobe sem `DATABASE_URL` (PGlite) e `make up` sobe com PostgreSQL, ambos com `GET /ready` respondendo `200`.
