# 04 - Observabilidade Base com OpenTelemetry (métricas e tracing)

## Objetivo
Dar aos módulos que vêm a seguir (catálogo, checkout, fila, worker) **uma forma única e neutra de fornecedor** de emitir métricas e spans, usando OpenTelemetry. O destino (Prometheus, Datadog, Collector) é decidido pelo exportador, sem tocar nos módulos. A integração completa fica marcada com `// TODO:` e é retomada no passo de operação.

- **Métricas:** reais neste passo, com SDK de métricas local e `GET /metrics` no formato Prometheus.
- **Traces:** só a API padrão; sem SDK registrado ela é no-op ("stub justificado", aceito pelo desafio), mas o código já nasce instrumentado.

## Stack
- `@opentelemetry/api` (API de métricas e traces).
- `@opentelemetry/sdk-metrics` + `@opentelemetry/exporter-prometheus` (leitor Prometheus e serializer).
- **Não** entram agora: `@opentelemetry/sdk-node`, exportadores OTLP, `@hono/otel`, auto-instrumentação.

## Requisitos
1. **`MeterProvider` injetado:** o composition root cria o `MeterProvider` com o leitor Prometheus e entrega um `Meter` a quem precisa. Nada de provider global: cada app (inclusive nos testes) tem o seu, sem vazamento de métricas entre testes. Os módulos dependem só do tipo `Meter` de `@opentelemetry/api`.
2. **`GET /metrics`** no formato de exposição do Prometheus (`text/plain; version=0.0.4`), servido pelo Hono a partir do leitor/serializer do exportador (sem o servidor HTTP próprio do exportador). Declarado no OpenAPI com a tag `infra`, sem envelope.
3. **Métricas HTTP** por middleware, seguindo as convenções semânticas do OpenTelemetry:
   - `http.server.request.duration` (histogram, segundos), com `http.request.method`, `http.route` e `http.response.status_code` (no Prometheus: `http_server_request_duration_seconds`);
   - `http.route` é o **template** da rota (`/orders/:orderId/status`), nunca o caminho real, para não explodir a cardinalidade.
4. **Helper de span** `withSpan(name, fn, attributes?)` em `src/shared/observability/`, usando o tracer da API: cria o span, registra a exceção e marca status de erro quando `fn` lança, e devolve o resultado. Sem SDK registrado é no-op.
5. **`// TODO:` explícitos** no código (sem implementar agora):
   - `instrumentation.ts` com `NodeSDK` + exportador OTLP de traces, ligado só quando `OTEL_EXPORTER_OTLP_ENDPOINT` estiver definido (`make up-obs` → Jaeger);
   - exportador OTLP de **métricas** (Datadog Agent ou OpenTelemetry Collector), ligado por variável de ambiente, convivendo com o `/metrics`;
   - `@hono/otel` para o span de servidor por requisição;
   - `trace_id`/`span_id` no mixin do logger e `correlationId` caindo no `trace_id` do span ativo (regra do prompt 03);
   - métricas de runtime do Node (CPU, memória, event loop);
   - flush de métricas e spans no graceful shutdown.

## Testes (escritos antes, comentados)
- `GET /metrics` responde `200` com o `content-type` do Prometheus.
- Depois de uma requisição, `http_server_request_duration_seconds` aparece com `http_request_method`, `http_route` (template) e `http_response_status_code`.
- Duas requisições para caminhos diferentes da mesma rota (`/items/1` e `/items/2`) geram **uma** série com `http_route="/items/:id"` e contagem 2.
- Rota inexistente não cria uma série por caminho.
- Apps diferentes não compartilham métricas (registro isolado por app).
- `withSpan` devolve o resultado de `fn` e repropaga o erro original, mesmo sem SDK.

## Restrições
- **NÃO** registrar SDK de traces nem exportar dados para fora do processo neste passo.
- **NÃO** usar provider global (`metrics.setGlobalMeterProvider`) nem registro global de métricas.
- **NÃO** usar `orderId`, `productId` ou caminhos reais como atributo de métrica.
- **NÃO** usar `any`.

## Critérios de Conclusão
1. `pnpm typecheck`, `pnpm lint` e `pnpm test` passam.
2. `curl localhost:3000/metrics` mostra as métricas HTTP com a API rodando (`make dev` e `make up`).
3. Os `// TODO:` estão no código, apontando o que falta para traces reais e para a integração com Datadog/Collector.
