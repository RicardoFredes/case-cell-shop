# Prompts de IA

Índice dos prompts usados com o Claude Code para construir este projeto. Cada prompt fica em um arquivo
próprio em [`prompts/`](prompts/), escrito e revisado por mim antes de qualquer código.

## Como trabalhei com a IA

- **Prompt primeiro:** cada passo começa por um prompt com escopo, restrições e critérios de conclusão.
  A IA revisa o prompt e aponta riscos antes da implementação; a decisão final é minha.
- **Testes antes do código:** os testes do passo são escritos comentados e revisados; a implementação
  vem em fatias, descomentando os testes de cada uma, com commit atômico e tudo passando.
- **Contexto fixo:** `AGENTS.md` e as skills em `.claude/skills/` definem arquitetura, padrões e commits.
- **Registro honesto:** a coluna "Observações" mostra onde a IA errou, foi corrigida ou mudou uma decisão.

## Índice

| # | Prompt | Status | Commits | Observações |
|---|---|---|---|---|
| 01 | [Setup inicial e arquitetura base](prompts/01-setup.md) | Em andamento (falta a estrutura vazia de `src/modules/`) | `7fed929` `53ed60b` `0250361` `84f9f3d` `04e7ea3` `c768890` `e8afa71` `2227af4` `a8400bf` `54d6734` `c0e2306` | A IA apontou que SQLite nos testes exigiria dois schemas Drizzle; troquei por PGlite. Depois a própria IA corrigiu a afirmação de que o PGlite reproduz concorrência (ele atende uma conexão por vez): testes de concorrência também rodam em PostgreSQL real. A IA achou o endpoint OTLP duplicado (`/v1/traces/v1/traces`) no compose. OpenTelemetry e EventBus saíram para prompts próprios para fechar o core primeiro. Adicionei a seção "Fronteiras e Acoplamento" depois de questionar o acoplamento com Hono e Drizzle. |
| 02 | [Infraestrutura de banco de dados](prompts/02-banco.md) | Concluído | `700547a` `47f2ddc` `537002e` | `/ready` (readiness) separado do `/health` (liveness) por sugestão da IA. Acrescentei `db:studio`. A primeira versão do cliente usava cast para chamar o migrator de cada driver e o typecheck barrou; a IA trocou por um migrator amarrado à instância concreta, sem cast. Os mesmos testes rodam em PGlite e, com `TEST_DATABASE_URL`, em PostgreSQL real. |
| 03 | [Contratos de resposta HTTP](prompts/03-contratos-api.md) | Concluído | `43efa42` `04cae6d` | A IA apontou a falta do `202 Accepted` (exigido pelo desafio) e o `type` fixo, que contraria a RFC 9457. Decidi: sem `/v1`, `data` sempre objeto (`data.items` em listas), `/health` sem envelope e `correlationId` caindo no `trace_id` do OpenTelemetry. Títulos dos problemas em inglês como padrão (o `detail` segue em português). O Hono só sinaliza JSON malformado pela mensagem da `HTTPException`, então o mapeamento para `MALFORMED_JSON` depende desse texto (isolado numa constante e coberto por teste). |
| 04 | [ERP fake (contrato e implementação em memória)](prompts/04-erp-fake.md) | Concluído | `9b759e9` `b03c89c` `de03ca7` `7035662` `903c30f` `6e4fb16` | A IA propôs começar já com a simulação de falhas e sem contrato genérico (cada módulo declararia a própria porta). Decidi pelo contrato `ErpService` com injeção de dependência no composition root e separei a simulação de falhas num passo próprio, para entregar primeiro o caminho que funciona. Por velocidade, os testes deste passo foram escritos junto com a implementação, sem a fase comentada. Depois pedi um produto genérico (`category` + `attributes` no lugar de `deviceModel`), para a loja escalar para outros tipos de produto sem mudar o contrato. Para os testes de cache, pedi um jeito de mudar o preço com o ERP rodando: `updateProduct` só no fake (testes de integração), e dublês do `ErpService` nos testes de unidade. |
| 05 | [Convenção de testes](prompts/05-convencao-testes.md) | Concluído | `eb08ea9` `15a4c5a` `77629fc` | Pedi testes de unidade ao lado do código (`.spec.ts`) e de integração em pasta própria. A IA trouxe o padrão do NestJS como referência, desaconselhou `__tests__/` (convenção do Jest que espalha pastas) e, sem suíte e2e prevista, recomendou `test/` plano por área em vez de `test/integration/`. Na migração, a IA renomeou um `describe` contra a restrição do próprio prompt e desfez antes do commit. |
| 06 | [Catálogo sem cache (baseline da vitrine)](prompts/06-catalogo.md) | Em andamento | | |
| NN | [Observabilidade (OpenTelemetry)](prompts/NN-observabilidade.md) | Rascunho | | Reescrito com OpenTelemetry: os módulos usam só a API (métricas e spans) e o exportador decide o destino (Prometheus em `/metrics`, Datadog ou Collector via OTLP). Adiado para depois do faturamento por decisão minha: sem endpoints de negócio, os testes mediriam rotas de mentira e o stub seria abstração para o futuro. Até lá, os fluxos novos nascem com log estruturado (`event`). |
| NN | [EventBus interno](prompts/NN-eventbus.md) | Rascunho | | Vem do prompt 01; entra só se algum módulo do core precisar de evento interno. |
