# 05 - Convenção de Testes (unidade ao lado do código, integração em `test/`)

## Objetivo
Separar testes de unidade e de integração por convenção de nome e local, no padrão popularizado pelo NestJS, antes de os módulos de negócio começarem. Nenhum teste muda o que verifica: o passo só move arquivos e ajusta a configuração.

## Convenção
| Tipo | Onde | Sufixo | O que é |
|---|---|---|---|
| Unidade | ao lado do arquivo testado, em `src/` | `.spec.ts` | Uma classe ou função isolada, com dublês das dependências. Sem app HTTP e sem banco. |
| Integração | `test/`, organizada por área (`test/http/`, `test/database/`, depois `test/catalog/`...) | `.test.ts` | Atravessa camadas: app via `app.request()`, SQL real no PGlite ou no PostgreSQL (`TEST_DATABASE_URL`). |
| Helpers | `test/helpers/` | — | Utilitários compartilhados (`createTestLogger`, `createTestDatabase`). |

- Sem suíte e2e por enquanto: o fluxo inteiro (inclusive worker em memória) cabe na integração. Se surgir e2e, ela entra em `test/e2e/`.
- Sem pastas `__tests__/`.
- Arquivo que mistura os dois tipos é dividido: os testes puros vão para o `.spec.ts`.

## Padrão de escrita (adicionado depois)
Todo teste, de unidade ou de integração, segue a skill `.claude/skills/testing/SKILL.md` (formato aberto
Agent Skills, lido por qualquer agente):
- `makeSut(overrides?)` cria o objeto testado e os dublês tipados; na integração, `createTestApp(overrides?)`
  faz esse papel. Builders `make<Algo>Input(overrides)` geram entradas válidas por padrão.
- Blocos `// Arrange`, `// Act` e `// Assert`, um comportamento por teste.
- Ordem: entrada inválida, regra de negócio, falha de dependência, bordas e, **por último**, o caminho
  feliz. Casos de erro provam que o efeito seguinte não aconteceu.
- Nomes em inglês sem o prefixo "should". Tabelas de casos com `it.each`.
- Os testes existentes foram refatorados para o padrão sem mudar nenhuma asserção.

## Requisitos
1. **Mover os testes atuais:**
   - Unidade → `src/config.spec.ts`, `src/shared/async/with-timeout.spec.ts`, `src/shared/http/helpers/response.helper.spec.ts` (`buildPaginationMeta`), `src/shared/http/schemas/envelope.schema.spec.ts` (`PaginationQuerySchema`), `src/infra/erp/fake-erp.service.spec.ts`, `src/infra/erp/catalog.seed.spec.ts`, `src/infra/telemetry/logger.spec.ts` (redact e logs fora de requisição).
   - Integração → `test/http/` (app, `/ready`, request context, log de requisição, Problem Details, envelopes) e `test/database/` (PGlite e PostgreSQL).
2. **vitest com dois projetos:** `unit` (`src/**/*.spec.ts`) e `integration` (`test/**/*.test.ts`). Scripts `pnpm test` (os dois), `pnpm test:unit` e `pnpm test:integration`.
3. **Build sem testes:** `tsconfig.build.json` exclui `src/**/*.spec.ts`, para que nada de teste vá para o `dist` nem para a imagem Docker.
4. **Documentação:** `AGENTS.md`, skill `backend-feature`, `prompts/01-setup.md` e `README.md` passam a descrever a convenção e os novos scripts.

## Restrições
- **NÃO** alterar asserções nem nomes de testes; só caminhos de import e local dos arquivos.
- **NÃO** criar suíte e2e.

## Critérios de Conclusão
1. `pnpm typecheck`, `pnpm lint` e `pnpm test` passam, com o mesmo número de testes de antes.
2. `pnpm test:unit` roda só os `.spec.ts`, e `pnpm test:integration` só os `.test.ts`.
3. `pnpm build` não gera nenhum arquivo `.spec.js` em `dist/`.
