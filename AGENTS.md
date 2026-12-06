# AGENTS.md

Guia de entrada para agentes de IA (Claude Code, Codex, Cursor, Copilot) e para quem chega ao projeto.
**Leia antes de editar:** este arquivo, `docs/architecture.md` (como o sistema funciona),
`docs/database.md` (modelagem e operações do banco) e `docs/coding-standards.md` (como o código é escrito).

## O projeto

Serviço backend da **CaseCellShop**, varejista de capinhas em hipercrescimento cujo ERP monolítico
(MySQL, somente leitura para nós) virou gargalo. Este serviço é uma camada própria da loja na frente do ERP:

- `GET /products`: vitrine com cache (TTL, stale-while-revalidate, single-flight, fallback);
- `POST /checkout`: reserva estoque de forma atômica, grava pedido + evento (outbox) e responde `202`;
- `GET /orders/{orderId}/status`: acompanhamento do pedido;
- worker assíncrono fatura no ERP com timeout, retry com backoff, DLQ e reconciliação.

É um desafio técnico: ERP, banco e fila são simulados em memória; interface só onde há troca real (cache memória/Redis, ERP fake, fila, relógio).
Redis é opcional via `REDIS_URL`.

## Stack

Node.js 22 · TypeScript estrito · Hono + `@hono/zod-openapi` · zod · pino · OpenTelemetry ·
`@prometheus-io/client` · ioredis (opcional) · vitest · biome · pnpm.

## Comandos

```bash
pnpm install
pnpm test         # vitest
pnpm typecheck    # tsc --noEmit
pnpm lint         # biome check
pnpm format       # biome check --write
```

Antes de todo commit: `pnpm typecheck && pnpm lint && pnpm test` passando.

## Regras de ouro (não negociáveis)

1. **Simples e por módulo:** cada módulo (`catalog`, `checkout`, `orders`, `billing`...) tem rota fina +
   serviço com a regra. Dependências entram pelo construtor e só o `app.ts` instancia. Interface só onde
   há segunda implementação real. Ver `docs/architecture.md#organização-do-código`.
2. **Cache é dica, não verdade.** Checkout nunca lê preço ou estoque do cache: preço vem da fonte e
   estoque é decidido pela reserva atômica.
3. **Todo efeito colateral é idempotente:** checkout (`Idempotency-Key`), consumidor da fila
   (status do pedido) e faturamento no ERP (`orderId` como referência externa).
4. **Todo I/O externo tem timeout.** Retry só na fila (backoff exponencial + jitter + DLQ), nunca em
   laço dentro de uma requisição HTTP.
5. **Timeout não é falha.** Estado incerto vai para `RECONCILING`, nunca direto para `FAILED`.
6. **Fluxo novo nasce observável:** log com `event`, métrica e span. Ver `docs/coding-standards.md#observabilidade`.
7. **Mudança de comportamento vem com teste** no mesmo commit. Concorrência se testa com concorrência real.
8. **Contrato primeiro:** toda rota é declarada com schema zod/OpenAPI, e todo erro sai como Problem Details (RFC 9457).

## Como trabalhar

- Passos pequenos: uma parte por vez, com teste, typecheck e lint, e **commit atômico** ao final de cada uma.
- Commits direto na branch `develop`; a `main` recebe a `develop` com merge `--no-ff` quando o autor pedir.
  Detalhes na skill `commit`.
- Dependências entram no passo que as usa (`pnpm add` junto do código), nunca antecipadas.
- Para criar ou alterar endpoint, serviço, worker ou infraestrutura, siga a skill
  `.claude/skills/backend-feature/SKILL.md` (o checklist vale para qualquer agente).
- Não invente requisito: na dúvida, pergunte. Simplificações de desafio vão documentadas no README.
- **Prompt primeiro:** todo passo começa por um prompt em `prompts/NN-assunto.md`, revisado e aprovado
  pelo autor antes de qualquer código. Execute só o escopo do prompt. `PROMPTS.md` é só o índice: ao
  avançar um passo, atualize o status, os commits e as observações (onde a IA errou ou foi corrigida).
- **Testes antes da implementação:** escreva os testes do passo **comentados** e peça revisão. Depois,
  implemente em fatias: a cada fatia, descomente os testes que ela cobre e faça um commit com tudo
  passando. Nenhum commit deixa teste falhando.
- Código, identificadores e nomes de arquivo em inglês; comentários, docs, logs e mensagens de erro em português.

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
