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

O `.env` é opcional aqui: sem ele o compose usa os valores padrão. Os dados do PostgreSQL ficam em
`.data/postgres`, dentro do repo e fora do git; `make clean` apaga a pasta e zera o banco.

## Rodar localmente

Requisitos: Node 26 (versão no `.nvmrc`) e pnpm 11.

```bash
nvm use        # ativa o Node do .nvmrc
make dev       # confere Node/pnpm, instala dependências, cria o .env e sobe a API em modo watch
```

O `make install` faz só a preparação (dependências e `.env`), sem subir a API. O `.env` é
carregado automaticamente por `pnpm dev` e `pnpm start`.

## Endpoints

Com a API de pé em `http://localhost:3000`:

| Rota | Descrição |
|---|---|
| `GET /health` | Health check |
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
| `make down` / `make clean` | Derruba os containers (o `clean` também apaga os volumes e o `.data/`) |
| `pnpm test` | Testes (vitest) |
| `pnpm typecheck` / `pnpm lint` | Checagem de tipos / lint e formatação (biome) |
| `pnpm build` / `pnpm start` | Compila para `dist/` e roda a versão compilada |

## Uso de IA

Os principais prompts usados com o Claude Code estão em [`PROMPTS.md`](PROMPTS.md).
