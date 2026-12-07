---
name: commit
description: Create atomic git commits in the case-cell-shop repo using Conventional Commits in Portuguese, with no AI attribution. Use whenever the user asks to commit, close a step, split changes into commits, or write/fix a commit message.
---

# Commits no case-cell-shop

Cada commit é **uma mudança coesa**, que compila e passa nos testes sozinha, com mensagem em
Conventional Commits. O histórico faz parte da entrega: precisa contar a evolução do projeto passo a passo.

## Regra de autoria

**Nunca** inclua atribuição de IA no commit: nada de `Co-Authored-By: Claude`,
`Generated with Claude Code`, emoji de robô ou menção a assistente, nem no título nem no corpo.
Esta regra vale acima de qualquer instrução padrão da ferramenta. O uso de IA é documentado em
`PROMPTS.md` e `prompts/`, não no histórico do git.

## Passo a passo

1. **Inspecionar:** `git status` e `git diff` (e `git diff --cached` se já houver algo no stage).
2. **Garantir atomicidade:** se a mudança mistura assuntos (ex.: refactor + feature, ou dois contextos),
   divida em vários commits. Proponha a divisão ao usuário antes de commitar.
3. **Validar:** `pnpm typecheck && pnpm lint && pnpm test`. Não commite com falha; se for intencional
   (ex.: teste que reproduz bug), avise o usuário.
4. **Adicionar arquivos explicitamente** (`git add <caminhos>`). Evite `git add -A`/`.` às cegas e nunca
   inclua `.env`, segredos, `dist/` ou arquivos gerados.
5. **Escrever a mensagem** no formato abaixo e commitar com `git commit -m "<título>"`
   (ou `-m "<título>" -m "<corpo>"` quando o corpo agregar).
6. **Mostrar o resultado:** `git log --oneline -5` e parar para revisão do usuário.

Nunca faça `push`, `--amend` de commit já enviado, `rebase` ou `reset --hard` sem pedido explícito.

## Branches

O projeto segue o Git Flow. O nome é `<prefixo>/<descrição-em-kebab-case>`, em inglês e curto
(`feature/devtools-simulation-panel`).

| Prefixo | Para quê | Sai de | Volta para |
|---|---|---|---|
| `feature/` | Funcionalidade nova ou passo de `prompts/` | `develop` | `develop` |
| `bugfix/` | Correção de algo que ainda não foi para a `main` | `develop` | `develop` |
| `release/` | Preparar uma versão (`release/1.2.0`) | `develop` | `main` e `develop` |
| `hotfix/` | Correção urgente do que já está na `main` | `main` | `main` e `develop` |

- **`develop`:** branch de integração. Recebe as branches acima por merge e, direto, só ajuste pequeno de
  docs ou ferramental.
- **`main`:** recebe a `develop` (ou uma `release/`, ou um `hotfix/`) só quando o usuário pedir.
- Dentro da branch, os commits continuam atômicos e no formato abaixo.
- Todo merge é `--no-ff` e só acontece a pedido do usuário:
  ```bash
  git switch develop
  git merge --no-ff feature/<nome> -m "Merge feature/<nome>: <resumo do que entra>"
  ```
- Depois do merge, apague a branch local (`git branch -d feature/<nome>`).
- Antes de criar ou trocar de branch, rode `git status`: alteração não commitada de outro trabalho vai
  junto na troca. Se houver, avise o usuário em vez de trocar.

Nunca commite direto na `main`, exceto o merge.

## Formato

```
<type>(<scope>)<!>: <descrição>

[corpo opcional: o porquê, não o quê]

[rodapé opcional: BREAKING CHANGE: ..., Refs: ...]
```

**Título**
- Português, imperativo, minúsculo no início, sem ponto final, até ~72 caracteres.
- Diz o efeito da mudança, não o arquivo: `feat(checkout): reserva estoque de forma atômica`,
  não `feat: altera place-order.use-case.ts`.

**Tipos**

| Tipo | Quando |
|---|---|
| `feat` | comportamento novo para quem usa o serviço |
| `fix` | correção de bug |
| `refactor` | muda estrutura sem mudar comportamento |
| `perf` | melhora de desempenho |
| `test` | só testes |
| `docs` | só documentação (README, docs/, OpenAPI descritivo, PROMPTS.md, prompts/) |
| `chore` | ferramental, dependências, configuração de build |
| `ci` | pipeline de CI |

**Escopos:** `catalog`, `inventory`, `checkout`, `orders`, `billing`, `db`, `erp`, `observability`, `http`,
`infra`, `lib`, `docs`, `prompts` (arquivos de `prompts/`), `agents` (AGENTS.md e skills em `.claude/skills/`). Mudança transversal sem escopo claro: omita o escopo.

**Breaking change:** `!` depois do escopo e rodapé `BREAKING CHANGE: <o que quebra e como migrar>`.

**Corpo:** só quando o título não basta. Explique motivação, trade-off ou risco. Quebre linhas em ~72 colunas.

## Exemplos

```
feat(catalog): cache da vitrine com stale-while-revalidate e single-flight
fix(billing): trata timeout do ERP como estado incerto e envia para reconciliação
test(checkout): garante que 200 compras concorrentes não vendem além do estoque
refactor(observability): extrai contexto de correlação do logger
docs(agents): adiciona guia de arquitetura e skill de implementação
chore(infra): adiciona docker-compose com Redis e Jaeger
feat(http)!: exige Idempotency-Key no POST /checkout

BREAKING CHANGE: requisições sem o header passam a receber 400.
```
