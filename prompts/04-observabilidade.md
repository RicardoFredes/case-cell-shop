<!-- Itens vindos do prompt 01 e do 03. Antecipado para antes dos módulos (ver 00-plano). Métricas entram na revisão deste prompt. -->

# 04 - Observabilidade: Tracing com OpenTelemetry

## Objetivo
Ligar request, cache, repositório, fila e worker em traces distribuídos, e correlacionar logs e traces.

## Stack
- `@opentelemetry/sdk-node`, `@opentelemetry/auto-instrumentations-node`, `@opentelemetry/exporter-trace-otlp-http`, `@hono/otel`.

## Requisitos
1. `src/infra/telemetry/instrumentation.ts`: inicialização do `NodeSDK`, carregada antes da aplicação (`--import`), com `OTEL_SERVICE_NAME` e exportação OTLP só quando `OTEL_EXPORTER_OTLP_ENDPOINT` estiver definido (sem ele, a API não tenta exportar nem polui os logs).
2. Span de servidor por requisição via `@hono/otel`.
3. Logger: o mixin do pino passa a incluir `trace_id` e `span_id` do span ativo.
4. `correlationId`: na ausência de `x-correlation-id` válido, usa o `trace_id` do span ativo (regra definida no prompt 03).
5. Shutdown gracioso faz flush dos spans pendentes.
6. Jaeger do `docker-compose` (`make up-obs`) mostra os traces.

## Testes
- Logs dentro de uma requisição trazem `trace_id`/`span_id` iguais aos do span ativo.
- `correlationId` cai no `trace_id` quando o cliente não envia `x-correlation-id`.
- Sem endpoint OTLP, nenhuma tentativa de exportação.
