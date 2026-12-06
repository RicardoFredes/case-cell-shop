# case-cell-shop

Serviço backend da **CaseCellShop**: vitrine de produtos com cache, checkout assíncrono e
acompanhamento do status do pedido. Feito para a Parte 1.B do desafio técnico.

> Em construção: por enquanto o serviço expõe só a base (health check, OpenAPI, erros em
> Problem Details e propagação de `x-request-id`/`x-correlation-id`).

## Rodar com Docker

Requisitos: Docker com o plugin `docker compose` e `make`. Não é preciso ter Node na máquina: as
dependências são instaladas e compiladas dentro da imagem.

```bash
make up        # API + PostgreSQL
make up-obs    # API + PostgreSQL + Jaeger (traces em http://localhost:16686)
make down      # derruba os containers
```

O `.env` é opcional aqui: sem ele o compose usa os valores padrão.

## Rodar localmente

Requisitos: Node 26 (versão no `.nvmrc`) e pnpm 11.

```bash
nvm use        # ativa o Node do .nvmrc
make dev       # confere Node/pnpm, instala dependências, cria o .env e sobe a API em modo watch
```

Sem `DATABASE_URL`, a API usa PGlite (PostgreSQL em memória): nada a instalar, mas os dados somem ao
reiniciar. Para usar o PostgreSQL do Docker, rode `make db` e descomente a `DATABASE_URL` no `.env`.
O Drizzle Studio (`pnpm db:studio`) só funciona com PostgreSQL real, não com o PGlite em memória.

O `make install` faz só a preparação (dependências e `.env`), sem subir a API. O `.env` é
carregado automaticamente por `pnpm dev` e `pnpm start`.

## Endpoints

Com a API de pé em `http://localhost:3000`:

| Rota | Descrição |
|---|---|
| `GET /health` | Liveness: o processo está de pé |
| `GET /ready` | Readiness: o banco responde (`503` em Problem Details se não) |
| `GET /docs` | Documentação interativa (Scalar) |
| `GET /openapi.json` | Especificação OpenAPI 3.1 |

## Comandos

| Comando | O que faz |
|---|---|
| `make` | Lista os atalhos do Makefile |
| `make install` | Prepara o ambiente local |
| `make dev` | Prepara o ambiente e roda a API em modo watch |
| `make up` / `make up-obs` | Sobe os containers (com ou sem Jaeger) |
| `make db` | Sobe só o PostgreSQL |
| `make logs s=api` | Acompanha os logs de um serviço |
| `make ps` / `make psql` | Status dos containers / console do PostgreSQL |
| `make down` / `make clean` | Derruba os containers (o `clean` também apaga os volumes) |
| `pnpm test` | Testes (vitest): unidade e integração |
| `pnpm test:unit` / `pnpm test:integration` | Só unidade (`src/**/*.spec.ts`) / só integração (`test/**/*.test.ts`) |
| `pnpm typecheck` / `pnpm lint` | Checagem de tipos / lint e formatação (biome) |
| `pnpm build` / `pnpm start` | Compila para `dist/` e roda a versão compilada |
| `pnpm db:generate` | Gera migration a partir dos schemas Drizzle |
| `pnpm db:migrate` / `pnpm db:studio` | Aplica migrations / abre o Drizzle Studio (exigem `DATABASE_URL`) |

## Uso de IA

Os principais prompts usados com o Claude Code estão em [`PROMPTS.md`](PROMPTS.md).
