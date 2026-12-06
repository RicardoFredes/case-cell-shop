# 07 - Produto Completo na Vitrine (imagens, marca, SKU, descrição e preço "de")

## Objetivo
Completar o produto que o ERP entrega e a vitrine mostra com os dados que uma loja de verdade exibe:
**imagens**, **SKU**, **descrição**, **marca**, **cor** e **preço "de"** (promoção). O contrato continua
genérico (passo 04): nada exclusivo de capinha fora de `attributes`.

Entra antes do cache (passos 08 e 09) e do checkout (10), para os dois já nascerem com o formato final
do produto. O checkout continua usando só `id` e `priceCents`.

**Pré-requisito:** passo 06 concluído (`GET /products`, módulos `products` e `inventory`).

## Escopo
- Contrato `ErpProduct`, seed do ERP fake, produto da vitrine, schema OpenAPI e testes.
- Fica de fora: status ativo/inativo e esconder descontinuados (evolução documentada), rota de detalhe
  (`GET /products/{id}`; o desafio pede só as três rotas), upload ou hospedagem de imagens, busca e
  filtros.

## Requisitos

### 1. Contrato do ERP (`src/infra/erp/erp.service.ts`)
```ts
export type ErpProductImage = {
  url: string; // URL absoluta https
  alt: string; // texto alternativo (acessibilidade), em português
};

export type ErpProduct = {
  id: string; // chave técnica estável (o estoque da loja espelha)
  sku: string; // código comercial do ERP, ex.: 'CCS-IP15-SIL'
  name: string;
  description: string;
  brand: string;
  category: string;
  attributes: Record<string, string>; // ex.: { deviceModel, material, color }
  images: ErpProductImage[]; // ordenadas; a primeira é a principal; pode vir vazia
  priceCents: number; // preço de venda: o único que o checkout cobra
  compareAtPriceCents: number | null; // preço "de"; null quando não há promoção
  updatedAt: string; // ISO 8601
};
```
- `brand`, `sku`, `description` e `images` são de qualquer produto, por isso são campos fixos. `color` é
  característica de capinha (e de alguns outros tipos), por isso vai em `attributes`.
- `compareAtPriceCents` é `null`, não opcional: o JSON tem sempre o mesmo formato.
- `FakeErpService`: a cópia defensiva passa a copiar também `images` (lista e objetos). `updateProduct`
  aceita os campos novos sem mudança de assinatura (`ErpProductChanges` já é parcial).

### 2. Seed do ERP fake (`src/infra/erp/catalog.seed.ts`)
Determinística, com os 30 ids atuais **inalterados** (o estoque da loja os espelha):
- `sku`: derivado do aparelho e do estilo (ex.: `CCS-IP15-SIL`), único.
- `description`: frase curta por estilo, com o modelo do aparelho.
- `brand`: duas ou três marcas fictícias (ex.: `CaseCell`, `ShieldPro`), por estilo.
- `attributes.color`: varia por estilo (ex.: `Preto`, `Transparente`, `Azul`).
- `images`: URLs em domínio reservado para exemplos (RFC 2606), sem hospedar arquivo:
  `https://images.casecellshop.example/products/<id>/<n>.webp`, com `alt` descritivo. A maioria com 3
  imagens, algumas com 1 e **um produto sem imagem** (caso de borda para a vitrine).
- `compareAtPriceCents`: alguns produtos em promoção (preço "de" maior que o de venda); o resto `null`.

### 3. Produto da vitrine (`src/modules/products/`)
`Product` passa a ter `sku`, `description`, `brand`, `images` e `compareAtPriceCents`, além dos campos
atuais. A vitrine repassa os dados do ERP com uma regra:
- **Preço "de" só quando é promoção de verdade:** se `compareAtPriceCents` não for maior que
  `priceCents` (dado inconsistente no ERP), a vitrine devolve `null` e registra log `warn`
  `products.invalid_compare_at_price` com o id. Mostrar "de R$ 59,90 por R$ 69,90" seria informação
  incorreta ao cliente, que é justamente o que o desafio pede para evitar.
- Produto sem imagem sai com `images: []`; quem decide o placeholder é o front.
- A ordem das imagens é a do ERP.

### 4. Contrato HTTP
- `ProductSchema` com os campos novos e exemplos; `ProductImageSchema` registrado no OpenAPI como
  `ProductImage` (`url` com formato `uri`).
- Nenhuma rota nova; o envelope e os erros não mudam.

### 5. README
Atualizar o exemplo da vitrine com os campos novos e registrar as evoluções: status ativo/inativo,
rota de detalhe e imagens em CDN real.

## Testes (escritos antes, comentados)
Seguindo a skill `testing`.

**Seed do ERP, unidade** (`src/infra/erp/catalog.seed.spec.ts`, atualizar):
- Ids continuam os mesmos 30 (o estoque depende deles) e os `sku` são únicos.
- Toda imagem tem `url` https no domínio de exemplo e `alt` não vazio.
- Todo `compareAtPriceCents` presente é maior que o `priceCents`.
- Formato do contrato: o teste de chaves passa a incluir os campos novos.

**ERP fake, unidade** (`src/infra/erp/fake-erp.service.spec.ts`, atualizar):
- Alterar `images` de um produto devolvido não altera o catálogo interno.

**Caso de uso, unidade** (`list-products.use-case.spec.ts`):
- `compareAtPriceCents` menor ou igual ao preço sai `null` e gera `products.invalid_compare_at_price`.
- Produto sem imagem sai com `images: []`.
- Caminho feliz: repassa `sku`, `description`, `brand`, `images` (na ordem) e `compareAtPriceCents`.

**Fluxo HTTP, integração** (`test/products/list-products.test.ts`):
- Preço "de" alterado no ERP (`erp.updateProduct`) aparece na próxima requisição.
- O item da vitrine tem o formato completo do contrato.
- `/openapi.json` registra `ProductImage`.

## Restrições
- **NÃO** mudar os ids da seed nem o `priceCents` que o checkout vai cobrar.
- **NÃO** criar rota nova nem filtro por status.
- **NÃO** apontar imagens para domínio real.
- **NÃO** usar `any`.

## Critérios de Conclusão
1. `pnpm typecheck`, `pnpm lint` e `pnpm test` passam.
2. `GET /products` devolve produtos com imagens, SKU, descrição, marca, cor e preço "de" coerente.
