# case-cell-shop

Serviço backend da **CaseCellShop**: vitrine de produtos com cache, checkout assíncrono e
acompanhamento do status do pedido. Feito para a Parte 1.B do desafio técnico.

> Em construção: por enquanto o serviço expõe a vitrine sem cache (`GET /products`) e a base (health
> check, OpenAPI, erros em Problem Details e propagação de `x-request-id`/`x-correlation-id`).

## Rodar com Docker

Requisitos: Docker com o plugin `docker compose` e `make`. Não é preciso ter Node na máquina: as
dependências são instaladas e compiladas dentro da imagem.

```bash
make up        # API + PostgreSQL
make seed      # estoque de demonstração (rode uma vez, com a API de pé)
make up-obs    # API + PostgreSQL + Jaeger (traces em http://localhost:16686)
make down      # derruba os containers
```

O `.env` é opcional aqui: sem ele o compose usa os valores padrão.

## Rodar localmente

Requisitos: Node 26 (versão no `.nvmrc`) e pnpm 11.

```bash
nvm use        # ativa o Node do .nvmrc
make dev       # confere Node/pnpm, instala dependências, cria o .env e sobe a API em modo watch
```

Sem `DATABASE_URL`, a API usa PGlite (PostgreSQL em memória): nada a instalar, mas os dados somem ao
reiniciar, e por isso a própria API semeia o estoque de demonstração ao subir. Para usar o PostgreSQL do
Docker, rode `make db`, descomente a `DATABASE_URL` no `.env` e popule o estoque com `make seed`.
O Drizzle Studio (`pnpm db:studio`) só funciona com PostgreSQL real, não com o PGlite em memória.

O `make install` faz só a preparação (dependências e `.env`), sem subir a API. O `.env` é
carregado automaticamente por `pnpm dev` e `pnpm start`.

## Endpoints

Com a API de pé em `http://localhost:3000`:

| Rota | Descrição |
|---|---|
| `GET /products?page=1&limit=20` | Vitrine: catálogo e preço do ERP com a disponibilidade da loja |
| `GET /health` | Liveness: o processo está de pé |
| `GET /ready` | Readiness: o banco responde (`503` em Problem Details se não) |
| `GET /docs` | Documentação interativa (Scalar) |
| `GET /openapi.json` | Especificação OpenAPI 3.1 |

## Comandos

| Comando | O que faz |
|---|---|
| `make` | Lista os atalhos do Makefile |
| `make install` | Prepara o ambiente local |
| `make dev` | Prepara o ambiente e roda a API em modo watch |
| `make up` / `make up-obs` | Sobe os containers (com ou sem Jaeger) |
| `make db` | Sobe só o PostgreSQL |
| `make seed` | Popula o estoque de demonstração no PostgreSQL (no container da API, se ela estiver no compose; senão, `pnpm db:seed` na máquina) |
| `make logs s=api` | Acompanha os logs de um serviço |
| `make ps` / `make psql` | Status dos containers / console do PostgreSQL |
| `make down` / `make clean` | Derruba os containers (o `clean` também apaga os volumes) |
| `pnpm test` | Testes (vitest): unidade e integração |
| `pnpm test:unit` / `pnpm test:integration` | Só unidade (`src/**/*.spec.ts`) / só integração (`test/**/*.test.ts`) |
| `pnpm typecheck` / `pnpm lint` | Checagem de tipos / lint e formatação (biome) |
| `pnpm build` / `pnpm start` | Compila para `dist/` e roda a versão compilada |
| `pnpm db:generate` | Gera migration a partir dos schemas Drizzle |
| `pnpm db:migrate` / `pnpm db:studio` | Aplica migrations / abre o Drizzle Studio (exigem `DATABASE_URL`) |

## Vitrine (`GET /products`)

Cada dado tem uma fonte só:

| Dado | Fonte | Como a vitrine usa |
|---|---|---|
| Nome, SKU, descrição, marca, categoria, atributos, imagens, preço e preço "de" | ERP (fake em memória, contrato `ErpService`) | Lido a cada requisição, com timeout (`ERP_CATALOG_TIMEOUT_MS`, padrão 1500 ms) |
| Disponibilidade | Banco da loja, tabela `product_stock` do módulo `inventory` | Uma consulta por página (`IN`), nunca uma por item |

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

- **Baseline sem cache:** toda requisição vai ao ERP. É de propósito: é a referência que o cache (passos
  08 e 09) precisa superar. Com `LOG_LEVEL=debug`, o log `products.listed` mostra `durationMs` e
  `erpDurationMs` de cada listagem. Enquanto o ERP fake não simula latência (passo 16), o baseline
  mostra o caminho (uma ida ao ERP por acesso), não a lentidão.
- **ERP fora ou lento:** a resposta é `503` em Problem Details (`CATALOG_UNAVAILABLE`) com
  `Retry-After: 5`, nunca `500` nem requisição pendurada. Não há retry dentro da requisição.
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
- **Estoque de demonstração:** maioria com 50 unidades, alguns esgotados, alguns com 1 a 3 (para a demo
  de concorrência do checkout) e um produto sem linha de estoque. A API nunca insere dados ao subir com
  PostgreSQL: a seed é um comando (`make seed`), não migration, e rodar de novo não repõe estoque vendido.

## Uso de IA

Os principais prompts usados com o Claude Code estão em [`PROMPTS.md`](PROMPTS.md).
