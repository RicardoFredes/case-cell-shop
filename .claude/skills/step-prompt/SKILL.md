---
name: step-prompt
description: Write, review or close a step prompt (prompts/NN-*.md) in the case-cell-shop repo with the standard sections, a self-contained spec and its PROMPTS.md index row. Use whenever a new step starts, a prompt draft is written or revised, or a step is closed in PROMPTS.md.
---

# Prompts de passo no case-cell-shop

Todo passo começa por um prompt em `prompts/NN-assunto.md`, aprovado pelo autor antes de qualquer código
(ver "Prompt primeiro" no `AGENTS.md`). O prompt é a **especificação do passo**: quem o lê sem nenhuma
conversa anterior precisa saber o que fazer, onde, o que fica de fora e como provar que terminou.

Vale para qualquer agente e para pessoas. Refactor pequeno de padrão não precisa de prompt: documente o
padrão na skill ou no `AGENTS.md`.

## 1. Ciclo de vida

1. **Rascunho** em `.temp/NN-assunto.md` (fora do git). `NN` é o próximo número livre em `PROMPTS.md`;
   passo sem ordem definida usa `NN-assunto.md` e status `Rascunho`.
2. **Revisão:** antes de pedir aprovação, rode o checklist da seção 5 e aponte ao autor riscos,
   alternativas e decisões em aberto. A decisão é do autor; não invente requisito.
3. **Aprovação:** copie para `prompts/NN-assunto.md`, acrescente a linha no índice do `PROMPTS.md` com status
   `Em andamento` e faça o commit `docs(prompts): adiciona o prompt NN de <assunto>`.
4. **Durante a implementação:** se o código mostrar que o prompt estava errado (caminho, nome, regra de
   fronteira), corrija o prompt **no mesmo commit** da correção e registre nas observações.
5. **Fechamento:** status `Concluído`, commits de código do passo na coluna "Commits" e a coluna
   "Observações" preenchida (seção 6).

## 2. Esqueleto

```markdown
# NN - Título curto

## Objetivo
Problema de hoje (o que falta ou o que quebra, com o comportamento atual) e o que muda com este passo.
Decisão central em negrito, com o motivo.

**Pré-requisitos:** passos e peças existentes de que depende (com caminho), e com qual passo roda em paralelo.

## Escopo
- O que este passo entrega, em itens curtos.
- Fica de fora:
  - <assunto> (passo NN, <nome>);

## Requisitos

### 1. <Peça> (`src/caminho/arquivo.ts`)
- Contrato, assinatura, comportamento e erros.

### N. Montagem
- Composition root, config, `.env.example`, rota de devtools.

## Testes
Seguindo a skill `testing`.

**<Peça>, unit test** (`src/.../x.spec.ts`):
- Invalid input / Business rules / Dependency failures / Edge cases / Happy path.

**<Rota>, integration test** (`test/integration/<área>/x.test.ts`):
- ...

## Restrições
- **NÃO** <o que não fazer>: <motivo>.

## Critérios de Conclusão
1. `pnpm typecheck`, `pnpm lint` e `pnpm test` passam.
2. <Verificação rodando a API: request, resposta, header ou log esperado>.
```

- As seções e a ordem são fixas. Uma seção extra é bem-vinda quando organiza uma decisão que o resto
  depende dela (ex.: "O que tem retry e o que não tem", no 18), sempre entre Escopo e Requisitos.
- Tabela para o que tem linhas e colunas: campos de config, rotas, cenários, situação → tratamento.

## 3. O que cada seção precisa ter

**Objetivo**
- Começa pelo estado atual concreto ("hoje a `MemoryQueue` descarta a mensagem"), não por teoria.
- Diz a decisão de arquitetura e por que ela, em uma ou duas frases.

**Escopo**
- "Fica de fora" sempre presente, com o passo que cuida de cada item. É o que impede o agente de
  antecipar trabalho e o revisor de cobrar o que não era do passo.

**Requisitos**
- Caminhos e nomes reais: arquivos, classes, contratos, erros, eventos de log, códigos de Problem Details.
  Confira no código antes de citar; nome inventado vira bug no próximo agente.
- Respeita as regras de ouro do `AGENTS.md`. Diga explicitamente, quando o passo toca nelas:
  - timeout de todo I/O externo e o que acontece quando estoura;
  - idempotência do efeito colateral;
  - timeout como estado incerto (`RECONCILING`), nunca `FAILED`;
  - retry só na queue;
  - log com `event` (nome e nível) para o fluxo novo;
  - rota com schema zod/OpenAPI e erro em Problem Details.
- Comportamento que se quer mudar com a API no ar (cenário de dev, falha simulada) é rota de devtools,
  não variável de ambiente com restart. Variável de ambiente só para o que é de deploy (URL, limite, timeout).
- Dependência nova entra aqui, com o motivo (lib só quando substitui helpers ou lógica difícil de acertar).

**Testes**
- Na ordem da skill `testing`, por arquivo, com o tipo (unit ou integration) e o caminho.
- Um item por comportamento. Não repita cenário que outro passo já cobre: cite o passo e corte.
- Concorrência com concorrência real; tempo e aleatoriedade injetados.

**Restrições**
- Em **NÃO** maiúsculo, cada uma com o motivo quando não é óbvio. Inclua o que o agente tenderia a
  fazer e não deve (mudar contrato, mexer em use case de outro módulo, ligar algo por padrão).

**Critérios de Conclusão**
- O primeiro é sempre typecheck, lint e test.
- Os demais são verificáveis rodando a API: comando ou request, e a resposta, header ou log esperado.

## 4. Regras de escrita

- **Autocontido:** sem citar o PDF do desafio, conversas, sessões, quem faz o quê ou coordenação entre
  agentes. Referência a outro passo é pelo número e nome ("passo 16, Faturamento").
- **Português com termos técnicos em inglês:** o termo que os devs falam em inglês não é traduzido (regra
  do `AGENTS.md`). Antes de mostrar o rascunho, procure no texto as traduções da coluna da esquerda e troque:

  | Não escreva | Escreva |
  |---|---|
  | fila, consumidor, entrega, reentrega | queue, consumer, delivery, redelivery |
  | tentativa, nova tentativa, retentar | attempt, retry |
  | atraso, recuo, teto | delay, backoff, cap |
  | prazo (de uma chamada), tempo esgotado | timeout |
  | fresco, frescor, prazo de validade | fresh, TTL, max-age |
  | vencido, velho, defasado (dado em cache) | stale |
  | lote | batch |
  | laço | loop |
  | sobreposição (de leituras) | overlap |
  | varredura completa, sincronização | full sync, sync |
  | reivindicação, trava, arrendamento | claim, lock, lease |
  | requisição, cabeçalho, carga | request, header, payload |
  | agendador, encerramento | scheduler, shutdown |
  | atualização em segundo plano | refresh em background |

  Termos do domínio da loja ficam em português (pedido, estoque, saldo, reserva, nota, faturamento, vitrine,
  desfecho), assim como palavras comuns que os docs já usam (linha, página, ciclo, réplica, rota). Na dúvida,
  veja como `docs/` e os prompts anteriores escrevem o termo.
- Identificadores, caminhos e nomes de teste em inglês dentro de crase.
- Frases curtas e diretas. Sem "deve-se", sem justificativa longa: o porquê cabe em uma frase.
- Não escreva o código. Assinatura, contrato e exemplo de payload sim; implementação não.

## 5. Checklist antes de pedir aprovação

- [ ] Objetivo diz o estado atual e a decisão central com o motivo.
- [ ] Pré-requisitos com caminhos que existem no código hoje.
- [ ] "Fica de fora" com o passo de cada item.
- [ ] Nenhuma regra de ouro violada; as que o passo toca estão explícitas.
- [ ] Todo I/O novo tem timeout; todo efeito colateral novo é idempotente.
- [ ] Fluxo novo com log `event` nomeado e nível.
- [ ] Nada que mude em runtime depende de variável de ambiente e restart.
- [ ] Testes na ordem da skill `testing`, sem cenário repetido de outro passo.
- [ ] Critérios verificáveis rodando a API.
- [ ] Sem referência a sessão, conversa ou ao PDF do desafio.
- [ ] Termos técnicos em inglês; prosa em português: texto conferido contra a tabela da seção 4.

## 6. Linha do `PROMPTS.md`

```markdown
| NN | [Título](prompts/NN-assunto.md) | Concluído | `abc1234` `def5678` | Observações |
```

- **Commits:** os de código, testes e docs do passo, em ordem; o commit que adiciona o prompt fica de fora.
- **Observações** é o registro honesto do trabalho com a IA, em prosa, primeira pessoa do autor:
  - o que a IA propôs e o autor decidiu ("A IA propôs X; decidi Y porque Z");
  - onde a IA errou e foi corrigida, inclusive no teste manual;
  - correções no prompt durante a implementação;
  - dispensas do fluxo (ex.: revisão dos testes comentados).
- Cada sessão edita só a linha do próprio passo.
