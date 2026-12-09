# Desafio Técnico CaseCellShop

Parte 1.A - Perguntas Conceituais

## Pergunta 1 — Diagnóstico, trade-offs e arquitetura alvo

> **Estimativa de carga no pico:**\
> 1 milhão de venda/mês → \~0,4 venda/s; fator de segurança de 10x para picos → \~4 venda/s\
> \+ 7 a 8 requisições ao ERP (preço, estoque, frete…) → \~**30 req/s** de venda.\
> Geralmente em e-commerce 80% do tráfego é vitrine (leitura), 20% é escrita: vitrine soma \~120 req/s →
> total pode chegar a \~150 req/s síncronos no ERP no pico.

### Performance da vitrine

**Problema raiz:** a loja integra com o ERP de forma síncrona, logo, está limitada ao desempenho do sistema,
que não foi projetado para escalar uma operação com picos de acessos e vendas.

**Impacto:** lentidão e indisponibilidade do ERP. Cliente não consegue acessar a vitrine e comprar, desiste
por demora. Empresa perde receita no melhor momento.

**Caminhos:**

- **Cache na vitrine:** bom 80/20, geralmente 80% do tráfego é leitura. É relativamente fácil de
  implementar, o custo é manter um Redis e a resposta sai em milissegundos. Em troca, pode mostrar um dado
  um pouco defasado (preço, estoque), dependendo do TTL.
- **Cache + banco próprio:** é mais complexo, mas tira a dependência direta do ERP, e a vitrine continua no
  ar mesmo se ele cair. Precisa de um worker para sincronizar os dados com o ERP (via webhook/eventos, se o
  ERP oferecer; se não, polling incremental + reconciliação periódica) e para invalidar o cache quando um
  dado muda.
- **Cache segmentado:** a parte estável do catálogo (nome, fotos, descrição) é servida pela CDN e nem chega
  ao backend. Preço e estoque vêm de um cache com TTL mais baixo. A complexidade é baixa a média (exige
  estratégia de invalidação da CDN), mas, nessa escala, o ganho sobre o Redis é pequeno, porque \~120 req/s
  de leitura ele aguenta com folga. Faz mais sentido como evolução se o tráfego crescer.

| Critério | Cache na vitrine | Cache + banco próprio | Cache segmentado |
|---|---|---|---|
| Custo | Baixo (Redis) | Médio (banco + worker) | Médio (CDN + Redis) |
| Complexidade | Baixa | Média (sync e reconciliação) | Média (invalidação da CDN) |
| Latência | ms no acerto; miss vai ao ERP | ms e estável, sem depender do ERP | Menor possível (borda) |
| Consistência | Defasada até o TTL | Defasada até o próximo sync | Catálogo defasado; preço e estoque com TTL curto |
| Esforço operacional | Baixo | Médio (monitorar o sync) | Médio |

**Prioridade:** Cache na vitrine, depois partir para um banco próprio. Cache segmentado, só se crescer muito.

### Consistência de estoque

**Problema raiz:** a loja não trata race conditions no checkout: consulta o estoque e só depois dá baixa no
ERP, sem reserva, e o ERP também não impede a venda sem estoque. No pico, dois clientes compram a mesma
última unidade (overselling).

**Impacto:** cancelamentos, estornos e ajustes manuais no ERP; mais suporte, reclamações e chargebacks, e a
reputação da loja cai.

**Caminhos:**

- **Lock no Redis por SKU:** serializa as compras, mas aumenta a latência e não elimina o overselling (o
  Redis cai ou o TTL expira antes do ERP responder). Não recomendado.
- **Banco próprio com reserva atômica:** o ERP segue como fonte de verdade, sincronizado por worker +
  reconciliação. A reserva é um update condicional atômico (disponível − reservado ≥ qtd) e expira se o
  pagamento não for aprovado.

| Critério | Lock no Redis por SKU | Banco próprio com reserva atômica |
|---|---|---|
| Custo | Baixo | Médio (banco + worker de sync) |
| Complexidade | Média (TTL do lock, falhas) | Média (reserva, expiração, sync) |
| Latência | Aumenta (compras serializadas) | Baixa (update atômico no banco) |
| Consistência | Não garante (lock expira, Redis cai) | Garante: não vende sem saldo |
| Esforço operacional | Médio (locks presos) | Médio (reconciliação com o ERP) |

**Prioridade:** banco próprio com reserva atômica, o único caminho que impede o overselling de fato.

### Resiliência do checkout

**Problema raiz:** o checkout chama o ERP de forma síncrona e fica limitado à capacidade dele. Sob
sobrecarga, o ERP falha, os retries pioram a carga e, sem idempotência, geram pedidos duplicados.

**Impacto:** o cliente vê erro e tenta de novo, gerando pedidos duplicados; falhas no meio do fluxo deixam
pontas soltas (ERP emitiu nota, atualizou estoque?), e cada caso vira investigação, cancelamento e estorno
manual.

**Caminhos:**

- **Síncrono protegido (idempotência + timeout + retry com backoff + circuit breaker):** a loja grava o
  pedido como PENDENTE com uma chave de idempotência antes de chamar o ERP; em caso de timeout, consulta o
  ERP antes de tentar de novo, então um retry nunca duplica o pedido; o backoff com jitter evita
  sobrecarregar o ERP e o circuit breaker corta as chamadas quando ele está instável, respondendo rápido ao
  cliente. É simples, mas não aumenta a capacidade: no pico, a loja continua limitada ao ERP.
- **Fila + outbox (assíncrono):** a loja grava o pedido e o evento na mesma transação e responde na hora com
  um id para o cliente acompanhar o status. Um worker consome a fila no ritmo que o ERP aguenta, absorvendo
  o pico. O pedido tem estados (PENDENTE → ENVIADO_ERP → CONFIRMADO/FALHOU) e, se falhar, libera a reserva
  e estorna, sem pontas soltas. Em troca, há mais infra (broker e workers), a confirmação fica eventual e o
  worker precisa ser idempotente (entrega at-least-once).

| Critério | Síncrono protegido | Fila + outbox |
|---|---|---|
| Custo | Baixo | Médio (broker + workers) |
| Complexidade | Baixa | Alta |
| Latência | Depende do ERP; falha rápido com circuit breaker | Resposta imediata (202); confirmação eventual |
| Consistência | Sem duplicação (idempotência) | Eventual, sem perda de pedido (outbox) |
| Esforço operacional | Baixo | Médio (monitorar fila e DLQ) |

**Rastreabilidade (vale para os dois):** cada pedido leva um id de correlação propagado em logs, mensagens e
chamadas ao ERP (trace com OpenTelemetry); cada mudança de estado, tentativa e erro é gravada num histórico
do pedido; após N falhas, o pedido vai para uma DLQ com alerta. O suporte consulta o status sem investigar
no ERP.

**Prioridade:** síncrono protegido agora, para acabar com a duplicação e a avalanche de retries; fila +
outbox como arquitetura alvo.

### Arquitetura alvo

**Visão final:** a loja deixa de depender do ERP em tempo real. Ela lê e escreve no próprio Postgres
(catálogo, saldo e reservas, pedidos, outbox e histórico), com Redis na frente da vitrine. Workers fazem a
ponte: um sincroniza catálogo, preço e saldo lendo o MySQL do ERP (acesso de leitura, de preferência numa
réplica), sem carregar a API; outro envia os pedidos pela fila com retry e DLQ. O ERP continua sendo a
fonte de verdade.

**Prioridades:**

- **N1 (30d) – parar de derrubar o ERP e acabar com o overselling:** cache da vitrine com TTL curto e
  proteção contra stampede; banco próprio com espelho de saldo, reserva atômica e pedidos com idempotência;
  timeout, retry com backoff e circuit breaker no checkout; logs estruturados com correlationId e métricas
  de cache e checkout.
- **N2 (60d) – checkout funciona com o ERP lento ou fora:** outbox + fila + worker com DLQ; estados e
  histórico do pedido; vitrine lendo do banco próprio; reconciliação de pedidos loja × ERP; traces ponta a
  ponta e alertas.
- **N3 (90d) – operação previsível e saída do datacenter:** reconciliação contínua de saldo e pedidos loja ×
  ERP, com alerta de divergência; SLOs, dashboards e runbooks; testes de carga no pico estimado; migração
  para serviços gerenciados (banco, Redis, fila) e autoscaling dos workers.

## Pergunta 2 — Cache, invalidação e performance da vitrine

### Camadas de cache

- **CDN + cache HTTP do navegador:** imagens e dados que mudam pouco (nome, descrição, categorias), com TTL
  longo. A maior parte desse tráfego nem chega ao backend.
- **Redis, entre a API da loja e a fonte de dados** (o ERP hoje, o banco próprio depois): guarda produtos,
  preço e disponibilidade, com preço e estoque em chaves separadas e TTL curto. No começo, o dado pode
  ficar defasado por alguns segundos quando muda no ERP. Com a evolução da arquitetura, um worker lê o banco
  do ERP em lotes, buscando os produtos com data de atualização maior que a última sincronizada, atualiza o
  banco próprio e invalida ou atualiza o cache em background. Uma reconciliação periódica completa pega o
  que o incremental perde (estoque em outra tabela, itens removidos).
- **Checkout, sem cache:** preço e disponibilidade são validados no banco próprio no momento da reserva. Um
  dado defasado na vitrine nunca vira uma venda com preço ou estoque errado.

### Estratégia de cache

- **TTL:** varia por tipo de dado, conforme o quanto ele muda e o custo de mostrá-lo errado.

  | Dado | Onde | TTL | Por quê |
  |---|---|---|---|
  | Imagens e catálogo | CDN | Horas | Mudam pouco |
  | Preço | Redis | Minutos | Muda pouco; atualizado por invalidação |
  | Estoque | Redis | Segundos | Muda a cada venda |

  Jitter de ±10% no TTL evita que as chaves expirem todas juntas. O TTL é a rede de segurança: quem mantém
  o dado atualizado é a invalidação.
- **Invalidação:** ao gravar uma mudança de preço ou estoque no banco próprio, o worker de sync apaga ou
  reescreve a chave do produto no Redis. Na CDN, purge por produto quando nome ou descrição mudam, e URLs
  versionadas para imagens.
- **Cache-aside / refresh-ahead:** cache-aside na leitura comum (miss → busca na fonte → grava com TTL).
  Para os produtos mais acessados (mais vendidos, produtos de campanha), refresh-ahead: a chave é renovada
  antes de expirar, e o cliente não paga o miss justamente no pico.
- **Fallback:** se o Redis cair, a vitrine lê direto do banco próprio, protegida por circuit breaker para
  não derrubá-lo. Se a fonte estiver indisponível, serve o último valor conhecido marcado como stale e
  mostra o estoque como "sob consulta". A venda nunca depende do cache: o checkout sempre valida no banco
  próprio.
- **Cache stampede:** num pico de campanha, milhares de acessos ao mesmo produto expirariam juntos e iriam
  todos à origem, que hoje é o ERP, o ponto mais frágil. Para evitar: só uma requisição por chave busca na
  origem (lock/single-flight), enquanto as outras recebem o valor anterior (stale-while-revalidate), além
  do jitter no TTL.

### Métricas

- **Ganho de performance e custo:** hit ratio por tipo de chave (catálogo, preço, estoque); latência
  p95/p99 do GET /products comparada com o período antes do cache; req/s da vitrine que ainda chegam ao ERP
  (devem cair na proporção do hit ratio); CPU e conexões do ERP no pico.
- **Sem dado velho ou incorreto:** idade do dado servido (agora − última atualização) por tipo; atraso do
  worker de sync em relação ao ERP; divergência entre cache e fonte, comparando uma amostra de produtos por
  minuto; taxa de checkouts recusados por "preço mudou" ou "sem estoque", o melhor sinal de que a vitrine
  mostrou algo errado. Alerta quando a idade ou a divergência passam do limite definido para cada tipo de
  dado.

## Pergunta 3 — Observabilidade, Datadog ou equivalente

### Logs estruturados

JSON, uma linha por fato de negócio, com um campo `event` de nome estável (`order.confirmed`,
`stock.oversold`), porque os alertas dependem dele.

- **Campos obrigatórios:** `timestamp`, `level`, `service`, `event`, `requestId`, `correlationId` e
  `traceId`.
- **Quando existirem:** `orderId`, `sku`, `idempotencyKey`, `attempt`, `durationMs` e `outcome`.
- **O que instrumentar:** resultado do cache na vitrine (hit, miss, stale), cada mudança de estado do
  pedido, cada chamada ao ERP com duração e resultado, retry, envio à DLQ e divergência de estoque. Dado
  pessoal e de cartão ficam fora do log.

### Métricas

| Fluxo | Counter | Gauge | Histogram |
|---|---|---|---|
| Cache | Leituras por resultado (hit, miss, stale) | Memória e evictions do Redis | Idade do dado servido |
| Checkout | Pedidos por resultado (aceito, sem estoque, preço mudou, erro) | Reservas ativas | Latência do POST /checkout |
| Fila | Mensagens por resultado (processada, retry, DLQ) | Tamanho da fila e da DLQ; idade da mensagem mais antiga | Tempo do pedido aceito até o desfecho |
| ERP | Chamadas por operação e resultado (sucesso, erro, timeout) | Estado do circuit breaker; atraso do sync | Latência por operação |

Labels só de conjunto fechado: `orderId` e `sku` vão no log e no trace, nunca em métrica.

### Traces

- **GET /products:** requisição → Redis → fonte de dados (só no miss) → resposta. Mostra de onde veio o
  tempo: cache, banco ou ERP.
- **POST /checkout assíncrono:** requisição → reserva + pedido + outbox. O contexto do trace viaja na
  mensagem, e o worker continua o mesmo trace até a chamada ao ERP. Sem isso, o trace acaba no 202 e a
  parte que mais falha fica invisível.

### SLI/SLO, alertas, dashboard e runbook

| SLI | SLO (ponto de partida) |
|---|---|
| Disponibilidade da vitrine e do checkout (sem 5xx) | 99,9% em 30 dias |
| Latência | Vitrine p95 < 200 ms; checkout p99 < 500 ms |
| Tempo do pedido aceito até o desfecho | 99% em até 1 min |
| Furo de estoque: pedidos aceitos e depois cancelados por falta de saldo | < 0,1% dos pedidos |

- **Alertas:** queima rápida do error budget; divergência de saldo loja × ERP ou venda acima do saldo; fila
  acumulando ou mensagem na DLQ; ERP com erro ou timeout acima de 10%; sync atrasado. Cada alerta aponta um
  sintoma para o cliente e tem um runbook.
- **Dashboard:** uma linha por fluxo (vitrine e cache, checkout, fila e workers, ERP), com os SLOs no topo.
- **Runbook**, sempre em quatro passos. Para "pedido sem desfecho": confirmar (listar os pedidos parados),
  investigar (logs pelo `orderId` e o trace), resolver (reprocessar, ou conferir a nota no ERP e fechar à
  mão) e verificar (estado final e fila vazia).

Com OpenTelemetry na aplicação, vale para o Datadog ou um equivalente aberto sem mudar o código.

## Pergunta 4 — Concorrência, estoque e idempotência

### Por que a checagem simples é insuficiente

Ler o saldo e depois gravar são dois passos. Duas compras simultâneas da última unidade leem 1, as duas
concluem que há estoque e as duas gravam. O bug não aparece em teste sequencial, só no pico.

| Técnica | Como funciona | Limite |
|---|---|---|
| Atomic update condicional | `UPDATE ... SET reservado = reservado + n WHERE disponível − reservado ≥ n`; zero linhas alteradas é "sem estoque" | Só para regra que cabe numa condição SQL |
| Pessimistic lock | `SELECT ... FOR UPDATE`, decide no código e depois grava | Lock mais longo, contenção e risco de deadlock |
| Reserva de estoque | Separa reservado de baixado: o checkout reserva, o desfecho do pedido confirma ou devolve | Toda falha precisa liberar a reserva, e ela precisa expirar |
| Distributed lock | Lock no Redis por SKU em volta da operação | Pode expirar no meio; é mais uma dependência na compra |

**Prioridade:** reserva de estoque gravada com atomic update condicional, na mesma transação do pedido. A
reserva é o modelo e o update condicional é o mecanismo. Pessimistic lock só se a regra ficar complexa;
distributed lock não, porque o dado já está num banco transacional.

### Idempotência

- **Retry e duplo clique:** o cliente envia uma chave de idempotência por compra, gravada no pedido com
  índice único, na transação da reserva. A repetição devolve o mesmo pedido, sem reservar de novo.
- **Reprocessamento:** a fila entrega at-least-once, então o worker só processa o pedido no estado esperado
  e ignora a mensagem repetida.
- **Chamada ao ERP:** o id do pedido vai como referência. Depois de um timeout, a loja consulta o ERP por
  essa referência antes de enviar de novo.

### Como testar

- **Concorrência real:** 50 checkouts simultâneos para 5 unidades resultam em exatamente 5 pedidos aceitos,
  45 recusados e saldo 0.
- **Banco real:** um banco em memória com uma conexão só serializa as compras e esconde o bug.
- **O teste tem de falhar quando deve:** trocando a reserva por "lê e depois grava", ele precisa quebrar.
- **Idempotência:** 20 requisições simultâneas com a mesma chave criam um pedido só.
- **Em produção:** o alerta de divergência de saldo continua medindo.

## Pergunta 5 — Mensageria, resiliência, contrato e IA

### Publicar antes ou depois de gravar o pedido

Nenhum dos dois, porque banco e fila não compartilham transação:

- **Antes de gravar:** se a transação falhar, o worker recebe um pedido que não existe (mensagem fantasma).
- **Depois de gravar:** se o processo cair entre o commit e a publicação, o pedido fica PENDENTE para
  sempre, com o estoque reservado (pedido fantasma).

A saída é o **outbox**: o evento é gravado numa tabela, na mesma transação do pedido e da reserva. Um
processo separado publica na fila e só marca o evento depois da confirmação do broker. Duplicata é
esperada, perda não; por isso o worker é idempotente. Com a fila fora, os eventos se acumulam e a venda
continua.

### Retry, DLQ e reconciliação

- **Retry só na fila**, com backoff exponencial e jitter, nunca em laço dentro da requisição do cliente.
- **Timeout não é falha:** o ERP pode ter processado. O pedido fica em ENVIADO_ERP, e a loja consulta o ERP
  antes de enviar de novo.
- **Erro definitivo não tem retry:** o pedido vai para FALHOU, a reserva é liberada e o pagamento é
  estornado.
- **DLQ:** após N tentativas, a mensagem é guardada inteira, com o motivo e o último erro, e gera alerta.
  Reprocessar é seguro porque o worker é idempotente.
- **Reconciliação:** um job compara pedidos e saldo da loja com o ERP, dá desfecho ao que ficou sem resposta
  e alerta a divergência que não consegue resolver sozinho.

### Ritmo do worker quando o ERP fica lento

A fila separa o ritmo de entrada do ritmo de processamento. Mandar mais carga a um ERP lento só piora:

- **Limite de concorrência** por worker e timeout em cada chamada.
- **Circuit breaker:** com o ERP instável, o worker para de chamar por um tempo e as mensagens esperam na
  fila, sem gastar tentativas.
- **Teto global de chamadas** entre os workers, no valor que o ERP aguenta. Autoscaling só ajuda quando o
  gargalo é o worker.

### OpenAPI, testes e IA

Os três estão demonstrados no repositório. Aqui, só o critério de cada um:

- **OpenAPI:** contrato primeiro. O mesmo schema valida a requisição e gera a documentação, com o fluxo
  assíncrono (202 e o endereço para acompanhar o status) e um formato único de erro.
- **Testes:** provam as garantias, não só o caminho feliz: um evento por pedido aceito, mensagem duplicada
  sem segundo envio ao ERP, retry até a DLQ e timeout resolvido pela reconciliação, com um ERP simulado de
  falhas ligáveis.
- **IA:** cada passo começa por um prompt escrito e revisado, com os testes antes do código. Typecheck,
  lint e testes servem de guardrails, e nada entra sem a minha aprovação. O PROMPTS.md lista os prompts e
  onde a IA errou ou foi corrigida.

---

Repositório da mini-tarefa: https://github.com/RicardoFredes/case-cell-shop
