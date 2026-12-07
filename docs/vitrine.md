# Vitrine (`GET /products`)

Cada dado tem uma fonte só:

| Dado | Fonte | Como a vitrine usa |
|---|---|---|
| Nome, SKU, descrição, marca, categoria, atributos, imagens, preço e preço "de" | ERP (fake em memória, contrato `ErpService`) | Lido do cache por página; na falta, do ERP com timeout (`ERP_CATALOG_TIMEOUT_MS`, padrão 1500 ms) |
| Disponibilidade | Banco da loja, tabela `product_stock` do módulo `inventory`: `on_hand - reserved`, o saldo copiado do ERP menos o reservado por pedidos sem desfecho (ver [Espelho do ERP](checkout.md#espelho-do-erp-preço-e-saldo)) | Fora do cache: uma consulta por página (`IN`) a cada requisição, nunca uma por item |

```bash
curl 'http://localhost:3000/products?page=1&limit=2'
```

Cada item (resumido):

```json
{
  "id": "case-iphone-15-silicone",
  "sku": "CCS-IP15-SIL",
  "name": "Capinha de Silicone iPhone 15",
  "description": "Silicone macio com toque aveludado e interior em microfibra que protege contra riscos. Compatível com iPhone 15.",
  "brand": "CaseCell",
  "category": "phone-case",
  "attributes": { "deviceModel": "iPhone 15", "material": "Silicone", "color": "Azul" },
  "images": [
    {
      "url": "https://images.casecellshop.example/products/case-iphone-15-silicone/1.webp",
      "alt": "Capinha de Silicone iPhone 15, vista frontal"
    }
  ],
  "priceCents": 5990,
  "compareAtPriceCents": null,
  "currency": "BRL",
  "availableQuantity": 50,
  "inStock": true
}
```

- **Cache strategies:** o tempo de cada entry vem de uma strategy em código
  (`src/infra/cache/cache-strategies.ts`), não de env: é política versionada junto com o código.
  `short` (fresh 1 s, stale-while-revalidate 9 s, stale-if-error 24 h) serve dados que mudam muito, como
  preço; `long` (fresh 1 h, stale-while-revalidate 23 h, stale-if-error 24 h), dados que quase não mudam.
  O catálogo usa `short`. Referência: os tempos seguem o `CacheShort`/`CacheLong` do Hydrogen (Shopify) e
  o stale-if-error de 24 h segue o exemplo da documentação da Fastly.
- **Estados do cache** (uma entry por combinação de `page` e `limit`, age = agora menos `cachedAt`):

  | Age da entry | Estado (`cache` no log) | O que a vitrine faz |
  |---|---|---|
  | sem entry | `miss` | Fetch no ERP e grava; com o ERP fora, `503` |
  | até o fresh | `hit` | Responde com a entry, sem chamar o ERP |
  | até o fim do stale-while-revalidate | `stale` | Responde na hora com a entry e faz o refresh em background |
  | até o fim do stale-if-error | `revalidated` ou `fallback` | Fetch no ERP antes de responder; se o ERP falhar, responde com a entry stale |

- **Transparência:** toda resposta da vitrine diz como o cache a atendeu, no corpo e em headers que o
  navegador e as ferramentas de HTTP entendem:

  | Onde | Exemplo | Para quê |
  |---|---|---|
  | `meta.cache` | `{ "stale": true, "ageSeconds": 3 }` | O front avisar que os preços podem ter mudado no ERP |
  | `Age` (RFC 9111) | `3` | Age do catálogo servido, em segundos |
  | `Cache-Status` (RFC 9211) | `case-cell-shop; hit; ttl=-2; detail=stale-while-revalidate` | Estado do cache: `hit`, `fwd=miss` ou `fwd=stale` (revalidated), `ttl` em segundos (negativo quando stale) e qual janela serviu o stale |
  | `Server-Timing` | `cache;desc="stale", erp;dur=0.0, total;dur=4.6` | Aparece na aba Timing do DevTools: estado do cache e tempos do ERP e total, em ms |
  | `Cache-Control` | `no-cache` | O cache é só do servidor: navegador e CDN não reaproveitam a resposta, porque a disponibilidade muda a cada venda |

  ```bash
  curl -si 'http://localhost:3000/products?limit=1' | grep -iE '^(age|cache-status|server-timing):'   # miss
  sleep 3
  curl -si 'http://localhost:3000/products?limit=1' | grep -iE '^(age|cache-status|server-timing):'   # stale
  ```

  Sem CORS configurado, o front precisa estar na mesma origem para ler esses headers; com outro domínio,
  entram `Access-Control-Expose-Headers` e `Timing-Allow-Origin`.

- **Single-flight:** requests simultâneos pela mesma página esperam o mesmo fetch no ERP, então cada
  instância faz no máximo uma ida ao ERP por página, inclusive com o cache vazio na subida (sem cache
  stampede).
- **Backoff entre refreshes:** depois de uma falha do ERP, a página entra em backoff exponencial com full
  jitter (base 1 s, cap 60 s, helper `backoffDelayMs` em `src/shared/async/backoff.ts`). Durante o
  backoff a vitrine não chama o ERP: responde com a entry stale ou `503`. Não é retry dentro do request:
  cada request faz no máximo um fetch e responde na hora; o backoff só evita bater no ERP no ritmo do
  tráfego justamente quando ele está fraco. Um sucesso zera o backoff.
- **O que não entra no cache:** a disponibilidade, que muda a cada venda e vem do banco em todo request
  (cacheá-la mostraria como disponível um produto já esgotado), e o erro do ERP: uma falha nunca fica
  guardada.
- **Preço defasado:** com o ERP no ar, um preço alterado aparece na vitrine em até 10 s (fresh mais
  stale-while-revalidate); com o ERP fora, o catálogo stale vale por até 24 h. O checkout não lê preço do
  cache: lê do espelho do ERP no banco da loja, atualizado a cada 1 min, e responde `409 PRICE_CHANGED`
  se o cliente viu outro valor, então ninguém é cobrado por um preço diferente sem saber. Por até 1 min
  depois de uma mudança, a vitrine pode já mostrar o preço novo e o checkout ainda ter o antigo: o `409`
  traz o valor do espelho.
- **Falha do cache:** se o cache falhar ao ler ou gravar, a vitrine segue direto para o ERP e registra
  `products.cache_unavailable`. O cache é otimização, não dependência.
- **Logs:** com `LOG_LEVEL=debug`, `products.listed` mostra `cache` (`hit`, `stale`, `miss`,
  `revalidated` ou `fallback`), `cacheAgeMs`, `durationMs` e `erpDurationMs`. Refresh em background gera
  `products.cache_refreshed` (debug) ou `products.cache_refresh_failed` (warn); fallback gera
  `products.catalog_unavailable` com `fallback: true`.
- **Cache em memória x Redis:** com `REDIS_URL`, o cache é o `RedisCache`, compartilhado entre as
  instâncias (o log `cache.selected` mostra `driver: "redis"`); sem ela, o `MemoryCache` (sobre a
  `lru-cache`), para testes, dev e uma instância só, com limite de `CATALOG_CACHE_MAX_ENTRIES` entries
  (padrão 1000; sai a menos usada), porque a key inclui a página escolhida pelo cliente. O contrato
  `Cache` é o mesmo, e a lógica de stale e single-flight, que fica no use case, vale igual para os dois.
- **Redis como cache, não como banco:** no compose ele roda com `maxmemory 64mb` e
  `maxmemory-policy allkeys-lru` (descarta a key menos usada, o mesmo papel do limite do `MemoryCache`),
  sem persistência e sem volume. Cada entry é gravada com `PX` (TTL em ms) e o próprio Redis a expira.
- **Redis lento ou fora:** todo comando tem timeout (`REDIS_COMMAND_TIMEOUT_MS`, padrão 200 ms) e, com a
  conexão caída, falha na hora (sem offline queue); a vitrine registra `products.cache_unavailable` e
  responde direto do ERP. A API sobe mesmo com o Redis fora e reconecta em background com backoff
  exponencial e jitter (log `cache.redis_error` enquanto isso, `cache.redis_connected` ao voltar). O Redis
  aparece no `/ready` só como informação: `checks.cache.status` fica `degraded`, mas a resposta continua
  `200`, porque sem ele a vitrine continua respondendo, e tirar todas as instâncias do load balancer por
  causa de um cache compartilhado derrubaria o serviço inteiro.
- **Single-flight com várias instâncias:** continua por instância (no máximo uma ida ao ERP por página
  por instância). Um lock distribuído (`SET NX`) seria a evolução se o número de instâncias crescer.
- **ERP fora ou lento sem catálogo stale utilizável:** a resposta é `503` em Problem Details
  (`CATALOG_UNAVAILABLE`) com `Retry-After: 5`, nunca `500` nem request pendurado. Não há retry dentro do
  request.
- **Produto sem estoque cadastrado:** aparece esgotado (`inStock: false`) e gera o log
  `products.stock_missing`. Na dúvida, não se vende o que não se sabe se existe.
- **Quantidade exata (`availableQuantity`):** exposta por decisão consciente, sabendo que concorrentes
  podem coletá-la. A evolução é trocar o número por uma faixa (`available`, `low`, `sold_out`).
- **Preço "de" (`compareAtPriceCents`):** só aparece quando é maior que o preço de venda. Se o ERP mandar
  um valor menor ou igual, a vitrine devolve `null` e registra `products.invalid_compare_at_price`:
  "de R$ 59,90 por R$ 69,90" seria informação errada ao cliente. O checkout cobra só o `priceCents`.
- **Imagens:** na ordem do ERP (a primeira é a principal), com `alt` para acessibilidade. Produto sem foto
  sai com `images: []` e o front decide o placeholder. As URLs da demo usam o domínio reservado
  `images.casecellshop.example` (RFC 2606) e não carregam arquivo.
- **Evoluções fora do escopo:** status ativo/inativo para esconder produtos descontinuados (o filtro tem
  de ser no ERP, senão a paginação quebra), rota de detalhe `GET /products/{id}` e imagens numa CDN real
  com tamanhos por dispositivo.
- **Produtos de cenário:** a primeira página da vitrine traz um produto por caso de teste manual, todos a
  R$ 49,90, com ids legíveis para usar direto no `curl`:

  | Id | Cenário |
  |---|---|
  | `produto_sem_estoque` | 0 unidades: checkout responde `409 OUT_OF_STOCK` |
  | `produto_uma_unidade` | 1 unidade: o primeiro checkout passa, o segundo recebe `409` |
  | `produto_estoque_baixo` | 3 unidades |
  | `produto_estoque_alto` | 1000 unidades, para testes de carga |
  | `produto_sem_linha_estoque` | sem linha na seed: aparece esgotado na vitrine até o primeiro sync criar a linha |
  | `produto_em_promocao` | preço "de" R$ 69,90 (`compareAtPriceCents`) |
  | `produto_sem_imagem` | sem imagens |
  | `produto_uma_imagem` | uma imagem só |

- **Estoque de demonstração:** os produtos de cenário têm no ERP simulado o saldo da tabela acima e os 30
  demais, 50 unidades. A seed (`make seed`) copia saldo e preço do ERP para o espelho; não é migration,
  e rodar de novo não repõe estoque vendido. O `produto_sem_linha_estoque` fica de fora da seed: quem cria
  a linha dele é o primeiro sync.
