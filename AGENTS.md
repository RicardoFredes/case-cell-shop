# AGENTS.md

Guia de entrada para agentes de IA (Claude Code, Codex, Cursor, Copilot) e para quem chega ao projeto.
**Leia antes de editar:** este arquivo, `prompts/01-setup.md` (arquitetura, estrutura de pastas e
fronteiras entre camadas) e o prompt do passo em andamento (índice em `PROMPTS.md`).

## O projeto

Serviço backend da **CaseCellShop**, varejista de capinhas em hipercrescimento cujo ERP monolítico
(MySQL, somente leitura para nós) virou gargalo. Este serviço é uma camada própria da loja na frente do ERP:

- `GET /products`: vitrine com cache (TTL, stale-while-revalidate, single-flight, fallback);
- `POST /checkout`: lê o preço do espelho do ERP, reserva estoque de forma atômica, grava pedido + evento
  (outbox) e responde `202`, sem chamar o ERP;
- `GET /orders/{orderId}/status`: acompanhamento do pedido;
- worker assíncrono fatura no ERP com timeout, retry com backoff, DLQ e reconciliação, e mantém o espelho
  de saldo e preço do ERP com um job de sync.

É um desafio técnico: o ERP e a fila são simulados; o banco da loja é PostgreSQL (PGlite em memória nos
testes e no dev sem `DATABASE_URL`). Interface só onde há troca real (ERP fake, fila, relógio).

## Stack

Node.js 26 LTS · TypeScript estrito · Hono + `@hono/zod-openapi` · zod · pino · Drizzle ORM +
PostgreSQL (`pg`) / PGlite · vitest · biome · pnpm · Docker Compose. OpenTelemetry entra no prompt de
observabilidade.

## Comandos

```bash
nvm use           # Node do .nvmrc
make install      # confere Node/pnpm, instala dependências e cria o .env
make dev          # API local em modo watch (PGlite sem DATABASE_URL)
make up           # API + PostgreSQL no Docker
pnpm test         # vitest: unidade + integração
pnpm test:unit    # só src/**/*.spec.ts
pnpm test:integration  # só test/integration/**/*.test.ts
pnpm typecheck    # tsc --noEmit
pnpm lint         # biome check
pnpm format       # biome check --write
```

Antes de todo commit: `pnpm typecheck && pnpm lint && pnpm test` passando.

## Regras de ouro (não negociáveis)

1. **Simples e por módulo:** cada módulo em `src/modules/<módulo>/` tem `http/` (rota fina),
   `use-cases/` (classes com a regra), `repositories/` e `database/` (Drizzle), e expõe só o necessário
   pelo `index.ts`. Dependências entram pelo construtor e só o composition root (`src/composition/`)
   instancia; `app.ts` só monta o HTTP e `server.ts` só faz boot e shutdown. Tudo que roda em background
   tem um arquivo em `src/workers/<nome>.worker.ts`, que só declara o worker (`WorkerDefinition`: nome,
   gatilho de queue ou timer, e o use case que chama), como a rota fina em `http/`. Quem monta é o
   `startWorker` (`src/composition/worker.ts`): a lista dele é o registro, e ele cria um
   `BackgroundWorker` por definição, que loga início, falha, ciclo lento e parada de todos do mesmo
   jeito. A regra nunca mora no worker. Hono e Drizzle nunca chegam aos casos de uso: a fronteira é fiscalizada pelo `pnpm lint`
   (ver "Fronteiras e Acoplamento" em `prompts/01-setup.md`). Interface só onde há segunda
   implementação real; contrato é `interface`, e toda classe que o implementa declara `implements`.
2. **Cache é dica, não verdade.** Checkout nunca lê preço ou estoque do cache (Redis ou memória): lê do
   espelho do ERP no PostgreSQL da loja, mantido pelo job de sync, e o estoque é decidido pela reserva atômica.
3. **Todo efeito colateral é idempotente:** checkout (`Idempotency-Key`), consumidor da fila
   (status do pedido) e faturamento no ERP (`orderId` como referência externa).
4. **Todo I/O externo tem timeout.** Retry só na fila (backoff exponencial + jitter + DLQ), nunca em
   laço dentro de uma requisição HTTP.
5. **Timeout não é falha.** Estado incerto vai para `RECONCILING`, nunca direto para `FAILED`.
6. **Fluxo novo nasce observável:** log estruturado com `event` (e, depois do prompt de observabilidade,
   métrica e span). Os eventos em `ALERTABLE_LOG_EVENTS` (`src/shared/observability/log-events.ts`) são
   contrato dos alertas: renomear exige atualizar a tabela de alertas de `docs/operacao.md` e `BREAKING CHANGE` no commit.
7. **Mudança de comportamento vem com teste** no mesmo commit. Concorrência se testa com concorrência real.
8. **Contrato primeiro:** toda rota é declarada com schema zod/OpenAPI, e todo erro sai como Problem Details (RFC 9457).
   Em `http/`, o schema do recurso, o contrato (`createRoute`) e o handler ficam em arquivos separados
   (`<recurso>.schema.ts`, `<módulo>.openapi.ts`, `<módulo>.routes.ts`); detalhes na skill `backend-feature`.

## Como trabalhar

- Passos pequenos: uma parte por vez, com teste, typecheck e lint, e **commit atômico** ao final de cada uma.
- Branches no padrão Git Flow: funcionalidade em `feature/<nome-em-kebab-case>` e correção em
  `bugfix/<nome>`, criadas a partir da `develop` e devolvidas a ela com merge `--no-ff` quando o autor
  pedir. Ajuste pequeno de docs ou ferramental pode ir direto na `develop`. A `main` recebe a `develop`
  com merge `--no-ff`, também só a pedido. Tabela completa na skill `commit`.
- Dependências entram no passo que as usa (`pnpm add` junto do código), nunca antecipadas.
- Para criar ou alterar endpoint, serviço, worker ou infraestrutura, siga a skill
  `.claude/skills/backend-feature/SKILL.md` (o checklist vale para qualquer agente).
- Não invente requisito: na dúvida, pergunte. Simplificações de desafio vão documentadas no README (resumo) e em `docs/` (detalhe).
- **Prompt primeiro:** todo passo começa por um prompt em `prompts/NN-assunto.md`, revisado e aprovado
  pelo autor antes de qualquer código. Execute só o escopo do prompt. `PROMPTS.md` é só o índice: ao
  avançar um passo, atualize o status, os commits e as observações (onde a IA errou ou foi corrigida).
  Para escrever, revisar ou fechar um prompt, siga `.claude/skills/step-prompt/SKILL.md`.
- **Testes antes da implementação:** escreva os testes do passo **comentados** e peça revisão. Depois,
  implemente em fatias: a cada fatia, descomente os testes que ela cobre e faça um commit com tudo
  passando. Nenhum commit deixa teste falhando.
- **Testes:** unidade em `.spec.ts` ao lado do arquivo testado (em `src/`, com dublês, sem app nem banco);
  integração em `test/integration/<área>/*.test.ts` (`client.get`/`client.post` do `createTestApp`, SQL real no PGlite
  ou PostgreSQL); helpers em `test/helpers/`. Sem `__tests__/` e sem e2e por enquanto (ver `prompts/05-convencao-testes.md`).
  Para escrever ou revisar qualquer teste, siga `.claude/skills/testing/SKILL.md` (`makeSut`, Arrange-Act-Assert,
  erros antes do caminho feliz). As skills em `.claude/skills/` usam o formato aberto Agent Skills e valem
  para qualquer agente, não só para o Claude Code.
- Código, identificadores, nomes de arquivo, nomes de testes (`describe`/`it`), comentários no código e
  `title` dos Problem Details em inglês; docs, logs e mensagens de erro (`detail`) em português.
- **Termos técnicos em inglês no texto em português** (prompts, README, `PROMPTS.md`): o termo que os devs
  usam em inglês não é traduzido. Ex.: queue, consumer, retry, attempt, delay, backoff, claim, delivery,
  request, timeout, cache, fallback, lock, batch, payload, shutdown, loop. A prosa continua em português.
- **Comentário só para o que o código não diz:** o porquê de uma decisão, uma regra que não pode ser
  quebrada (ordem de lock, atomicidade, idempotência) ou um contrato que o tipo não expressa. Não comente
  o que o nome já diz nem conte história do processo (passo, prompt, "entra depois"): isso fica no commit
  e em `prompts/`. Formato de valor (URL, ISO 8601) vai no schema zod, onde é validado. Comentário
  desatualizado engana o próximo agente: ao mudar o código, mude ou apague o comentário junto.
- **Arquivo limpo, helper no lugar certo:** um arquivo guarda a sua responsabilidade; função auxiliar que
  não depende do domínio sai dele. Antes de escrever helper, procure API nativa (`structuredClone`,
  `Intl`, `node:crypto`); lib só quando substituir vários helpers ou lógica difícil de acertar. Destinos
  e critérios na seção "Helpers" da skill `backend-feature`.

## Commits

Conventional Commits em português, atômicos, **sem atribuição de IA** (sem `Co-Authored-By` nem
"Generated with"). Regras completas, tipos, escopos e passo a passo em `.claude/skills/commit/SKILL.md`.

```
<type>(<scope>): <descrição no imperativo>
```

```
feat(catalog): cache da vitrine com stale-while-revalidate
test(checkout): garante que 200 compras concorrentes não vendem além do estoque
fix(billing): trata timeout do ERP como estado incerto
```
