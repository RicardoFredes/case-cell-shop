# Shortcuts for the local Docker Compose environment. `make` with no target lists the commands.
COMPOSE := docker compose
OTLP_COLLECTOR := http://lgtm:4318
RABBITMQ_URL_COMPOSE := amqp://guest:guest@rabbitmq:5672
# The compose PostgreSQL seen from the host. A shell variable wins over the .env, even an empty one: `make dev`
# uses this database and keeps cache and queue in memory whatever the .env says.
DATABASE_URL_LOCAL := postgres://postgres:postgres@localhost:5432/app_db
DEV_ENV := DATABASE_URL=$(DATABASE_URL_LOCAL) REDIS_URL= RABBITMQ_URL=
# Longer intervals so each state of an order lasts long enough to be watched: PENDING until the relay
# publishes, RECONCILING until the reconciliation asks the ERP. Debug logs show every worker cycle.
SLOW_ENV := OUTBOX_POLL_INTERVAL_MS=10000 RECONCILIATION_INTERVAL_MS=15000 PRODUCT_SYNC_INTERVAL_MS=30000 LOG_LEVEL=debug
PNPM_VERSION := $(shell node -p "require('./package.json').packageManager.split('@')[1]" 2>/dev/null)

.DEFAULT_GOAL := help
.PHONY: help install dev dev-slow studio up up-lite up-obs up-queue up-all up-all-slow rabbitmq db seed down clean logs ps psql redis redis-cli redis-keys redis-flush redis-get

help: ## Lista os comandos disponíveis
	@grep -E '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-12s\033[0m %s\n", $$1, $$2}'

install: ## Confere Node/pnpm, instala as dependências e cria o .env a partir do .env.example
	@command -v node >/dev/null || { echo "Node não encontrado. Instale o Node $$(cat .nvmrc) (ex.: nvm install)."; exit 1; }
	@[ "$$(node -p 'process.versions.node.split(".")[0]')" = "$$(cat .nvmrc)" ] || \
		{ echo "Node $$(node -v) ativo, mas o projeto usa o $$(cat .nvmrc). Rode: nvm use"; exit 1; }
	@command -v pnpm >/dev/null || { echo "pnpm não encontrado. Instale com: npm i -g pnpm@$(PNPM_VERSION)"; exit 1; }
	pnpm install --frozen-lockfile
	@[ -f .env ] || { cp .env.example .env && echo ".env criado a partir do .env.example"; }

dev: install ## Sobe o PostgreSQL no Docker, aplica a seed e roda a API na máquina em modo watch (cache e fila em memória)
	$(COMPOSE) up -d --wait postgres
	$(DEV_ENV) pnpm db:seed
	$(DEV_ENV) pnpm dev

dev-slow: install ## Como o `make dev`, com relay, reconciliação e sync mais lentos e log em debug, para acompanhar cada status
	$(COMPOSE) up -d --wait postgres
	$(DEV_ENV) pnpm db:seed
	$(DEV_ENV) $(SLOW_ENV) pnpm dev

studio: ## Abre o Drizzle Studio no PostgreSQL do compose (https://local.drizzle.studio)
	DATABASE_URL=$(DATABASE_URL_LOCAL) pnpm db:studio

up: ## Sobe API + Postgres + Redis (com build da imagem)
	$(COMPOSE) up -d --build

# --no-deps keeps Redis down; the empty API_REDIS_URL makes the API use the in-memory cache.
up-lite: ## Sobe só API + Postgres no Docker (cache e fila em memória), espera ficar healthy e aplica a seed
	$(COMPOSE) up -d --wait postgres
	API_REDIS_URL= $(COMPOSE) up -d --build --wait --no-deps api
	@$(MAKE) --no-print-directory seed

up-obs: ## Sobe API + Postgres + Redis + Grafana com métricas, logs e traces (http://localhost:3001)
	OTEL_EXPORTER_OTLP_ENDPOINT=$(OTLP_COLLECTOR) $(COMPOSE) --profile observability up -d --build

up-queue: ## Sobe API + worker + Postgres + Redis + RabbitMQ (UI em http://localhost:15672, guest/guest)
	RABBITMQ_URL=$(RABBITMQ_URL_COMPOSE) $(COMPOSE) --profile queue up -d --build

up-all: ## Sobe tudo (API, worker, Postgres, Redis, RabbitMQ e Grafana), espera ficar healthy e aplica a seed
	OTEL_EXPORTER_OTLP_ENDPOINT=$(OTLP_COLLECTOR) RABBITMQ_URL=$(RABBITMQ_URL_COMPOSE) $(COMPOSE) --profile full up -d --build --wait
	@$(MAKE) --no-print-directory seed

up-all-slow: ## Como o `make up-all`, com relay, reconciliação e sync mais lentos e log em debug, para acompanhar cada status
	$(SLOW_ENV) $(MAKE) --no-print-directory up-all

db: ## Sobe Postgres e Redis, para rodar `pnpm dev` na máquina
	$(COMPOSE) up -d postgres redis

seed: ## Popula o estoque de demonstração no PostgreSQL (no container da API se ela estiver no compose)
	@if [ -n "$$($(COMPOSE) ps --status running -q api 2>/dev/null)" ]; then \
		$(COMPOSE) exec api node dist/seed.js; \
	else \
		pnpm db:seed; \
	fi

down: ## Derruba os containers (mantém os volumes)
	$(COMPOSE) --profile '*' down

clean: ## Derruba os containers e apaga os volumes (zera o banco)
	$(COMPOSE) --profile '*' down -v

logs: ## Acompanha os logs (filtre com s=<serviço>, ex.: make logs s=api)
	$(COMPOSE) logs -f $(s)

ps: ## Status dos containers
	$(COMPOSE) --profile '*' ps

psql: ## Abre o psql no Postgres do compose
	$(COMPOSE) exec postgres sh -c 'psql -U "$$POSTGRES_USER" -d "$$POSTGRES_DB"'

rabbitmq: ## Sobe só o RabbitMQ, para rodar `pnpm dev` e `pnpm worker` na máquina com RABBITMQ_URL
	$(COMPOSE) up -d --wait rabbitmq

redis: ## Sobe só o Redis (cache da vitrine) e espera ficar healthy
	$(COMPOSE) up -d --wait redis

redis-cli: ## Abre o redis-cli no Redis do compose
	$(COMPOSE) exec redis redis-cli

redis-keys: ## Lista as keys com TTL e tamanho (filtre com p=<padrão>, ex.: make redis-keys p='products:*')
	@$(COMPOSE) exec -T -e PATTERN='$(or $(p),*)' redis sh -s < scripts/redis-keys.sh

redis-flush: ## Apaga todas as keys do cache (a próxima request de cada página é um miss)
	@echo "apagando $$($(COMPOSE) exec -T redis redis-cli DBSIZE | tr -d '\r') keys"
	@$(COMPOSE) exec -T redis redis-cli FLUSHDB

redis-get: ## Mostra o valor de uma key com o JSON formatado (ex.: make redis-get k='products:catalog:page=1:limit=20')
	@test -n '$(k)' || { echo "Informe a key: make redis-get k='<key>'"; exit 1; }
	@$(COMPOSE) exec -T redis redis-cli GET '$(k)' | python3 -m json.tool --no-ensure-ascii
