# Atalhos para o ambiente local com Docker Compose. `make` sem alvo lista os comandos.
COMPOSE := docker compose
OTLP_JAEGER := http://jaeger:4318
PNPM_VERSION := $(shell node -p "require('./package.json').packageManager.split('@')[1]" 2>/dev/null)

.DEFAULT_GOAL := help
.PHONY: help install dev up up-obs db down clean logs ps psql

help: ## Lista os comandos disponíveis
	@grep -E '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-8s\033[0m %s\n", $$1, $$2}'

install: ## Confere Node/pnpm, instala as dependências e cria o .env a partir do .env.example
	@command -v node >/dev/null || { echo "Node não encontrado. Instale o Node $$(cat .nvmrc) (ex.: nvm install)."; exit 1; }
	@[ "$$(node -p 'process.versions.node.split(".")[0]')" = "$$(cat .nvmrc)" ] || \
		{ echo "Node $$(node -v) ativo, mas o projeto usa o $$(cat .nvmrc). Rode: nvm use"; exit 1; }
	@command -v pnpm >/dev/null || { echo "pnpm não encontrado. Instale com: npm i -g pnpm@$(PNPM_VERSION)"; exit 1; }
	pnpm install --frozen-lockfile
	@[ -f .env ] || { cp .env.example .env && echo ".env criado a partir do .env.example"; }

dev: install ## Prepara o ambiente e roda a API localmente em modo watch (porta do .env)
	pnpm dev

up: ## Sobe API + Postgres (com build da imagem)
	$(COMPOSE) up -d --build

up-obs: ## Sobe API + Postgres + Jaeger (UI em http://localhost:16686)
	OTEL_EXPORTER_OTLP_ENDPOINT=$(OTLP_JAEGER) $(COMPOSE) --profile observability up -d --build

db: ## Sobe só o Postgres, para rodar `pnpm dev` na máquina
	$(COMPOSE) up -d postgres

down: ## Derruba os containers (mantém os volumes)
	$(COMPOSE) --profile '*' down

clean: ## Derruba os containers e apaga os volumes e o .data/ (zera o banco)
	$(COMPOSE) --profile '*' down -v
	rm -rf .data

logs: ## Acompanha os logs (filtre com s=<serviço>, ex.: make logs s=api)
	$(COMPOSE) logs -f $(s)

ps: ## Status dos containers
	$(COMPOSE) --profile '*' ps

psql: ## Abre o psql no Postgres do compose
	$(COMPOSE) exec postgres sh -c 'psql -U "$$POSTGRES_USER" -d "$$POSTGRES_DB"'
