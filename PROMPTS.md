# Prompts de IA

Índice dos prompts usados para construir este projeto. Cada passo do trabalho começa por um prompt
escrito por mim em `prompts/`, executado com o Claude Code e revisado antes de virar commit.

## Como trabalhei com IA

- **Contexto fixo:** `AGENTS.md`, `docs/` e as skills em `.claude/skills/` definem arquitetura, padrões e
  regras de commit. A IA parte deles em toda execução, sem precisar que eu repita o contexto.
- **Um prompt por passo:** cada arquivo em `prompts/` tem escopo pequeno e critério de aceite, e gera um
  ou poucos commits atômicos.
- **Revisão humana a cada passo:** nada é commitado sem typecheck, lint, testes e a minha revisão.
- **Registro honesto:** a coluna "Intervenções" mostra onde a IA errou, exagerou ou foi corrigida.

## Índice

| # | Prompt | Escopo | Commits | Intervenções |
|---|---|---|---|---|
| | | | | |

## Prompts reutilizáveis

Prompts que o time poderia usar no dia a dia deste sistema (revisão adversarial, testes de concorrência,
revisão de contrato, análise de incidente).

| Prompt | Para quê |
|---|---|
| | |
