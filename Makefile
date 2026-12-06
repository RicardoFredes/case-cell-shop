# Atalhos para o ambiente local com Docker Compose. `make` sem alvo lista os comandos.
COMPOSE := docker compose
OTLP_JAEGER := http://jaeger:4318

.DEFAULT_GOAL := help
.PHONY: help up up-obs db down clean logs ps psql

help: ## Lista os comandos disponíveis
	@grep -E '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-8s\033[0m %s\n", $$1, $$2}'

up: ## Sobe API + Postgres (com build da imagem)
	$(COMPOSE) up -d --build

up-obs: ## Sobe API + Postgres + Jaeger (UI em http://localhost:16686)
	OTEL_EXPORTER_OTLP_ENDPOINT=$(OTLP_JAEGER) $(COMPOSE) --profile observability up -d --build

db: ## Sobe só o Postgres, para rodar `pnpm dev` na máquina
	$(COMPOSE) up -d postgres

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
