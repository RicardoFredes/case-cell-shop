# 04 - ERP Fake (contrato e implementação em memória)

## Objetivo
O ERP legado é a fonte de **catálogo e preço**. Este passo cria o **contrato** `ErpService` e uma implementação em memória, `FakeErpService`, que funciona de verdade e é **injetada no composition root no lugar do ERP real**. Quem usar o ERP (catálogo, checkout, faturamento) depende só do contrato, nunca da implementação.

A simulação de falhas (latência, timeout, indisponibilidade, caos por config) fica para um passo próprio, mais adiante. Até lá, os testes de resiliência usam dublês simples que implementam o mesmo contrato.

## Requisitos

### 1. Contrato (`src/infra/erp/erp.service.ts`)
```ts
export type ErpProduct = {
  id: string;
  name: string;
  category: string; // ex.: 'phone-case', 'screen-protector', 'charger'
  attributes: Record<string, string>; // específicos da categoria, ex.: { deviceModel: 'iPhone 15', material: 'Silicone' }
  priceCents: number; // centavos inteiros: sem ponto flutuante em dinheiro
  updatedAt: string; // ISO 8601
};

export type ErpCallOptions = { signal?: AbortSignal };

export type ErpService = {
  listProducts(
    page: { page: number; limit: number },
    options?: ErpCallOptions,
  ): Promise<{ items: ErpProduct[]; totalItems: number }>;
  getProductsByIds(ids: string[], options?: ErpCallOptions): Promise<ErpProduct[]>;
};
```
- **Contrato genérico de produto:** nenhum campo é exclusivo de capinha. O que muda por tipo de produto (modelo do aparelho, material, cor, potência...) vai em `attributes`, e `category` diz o tipo. Vender película ou carregador não muda o contrato, só os dados.
- O `signal` já faz parte do contrato para que o ERP real (e o timeout dos chamadores) não mude a assinatura depois.
- `getProductsByIds` devolve só os encontrados, na ordem pedida. Quem chama decide o que fazer com o que faltou.
- Novas operações (faturamento) entram no contrato no passo que as usa.

### 2. Implementação em memória (`src/infra/erp/fake-erp.service.ts`)
- `class FakeErpService implements ErpService`, com o catálogo injetado pelo construtor (padrão: a seed).
- Ordem estável na listagem; página além do fim vem vazia.
- Devolve cópias: quem chama não consegue alterar o catálogo interno.
- Com `signal` já abortado, rejeita sem fazer nada.
- **Controle de estado para testes de integração:** `updateProduct(id, changes)` altera um produto em memória (preço, nome, `attributes`...) e atualiza o `updatedAt` pelo relógio injetado no construtor (`now`, padrão `() => new Date()`). Id inexistente lança erro. O método é **só do fake**, fora do contrato `ErpService`: casos de uso nunca o veem.
- **Dois jeitos de controlar o ERP nos testes:** testes de unidade (caso de uso, cache) usam um dublê simples do `ErpService` ou `vi.fn()`; testes de integração usam o `FakeErpService` injetado e mudam o estado com `updateProduct` (ex.: preço mudou no ERP e a vitrine atualiza depois do TTL).

### 3. Seed (`src/infra/erp/catalog.seed.ts`)
- `CATALOG_SEED`: cerca de 30 capinhas (`category: 'phone-case'`, com `deviceModel` e `material` em `attributes`) com **ids estáveis**, que o estoque da loja vai espelhar no passo 05.

### 4. Injeção de dependência
- `src/infra/erp/index.ts` expõe o contrato, o fake e a seed.
- `server.ts` cria o `FakeErpService` e o entrega a `createApp({ logger, database, erp })`, com um `// TODO:` apontando onde o ERP real entraria.
- Casos de uso podem importar **só os tipos** do contrato (`import type { ErpService } from '.../infra/erp/index.js'`). A tabela de fronteiras do `prompts/01-setup.md` passa a dizer isso.

## Testes
Em `test/infra/fake-erp.service.test.ts`:
- `listProducts` pagina a seed com `totalItems` estável; a página 2 continua a 1; página além do fim vem vazia.
- `getProductsByIds` devolve os encontrados na ordem pedida e ignora ids desconhecidos.
- Alterar um produto devolvido não altera o catálogo interno.
- Catálogo customizado pelo construtor substitui a seed.
- `signal` já abortado rejeita.
- `updateProduct` muda o preço visto por `listProducts` e `getProductsByIds`, mantém a ordem da listagem, atualiza o `updatedAt` com o relógio injetado e rejeita id inexistente.
- A seed tem ids únicos e preços em centavos inteiros positivos.
- Todo produto da seed tem `category` e `attributes` (só strings); nenhum campo de capinha fica fora de `attributes`.

## Restrições
- **NÃO** simular latência, timeout ou erros neste passo.
- **NÃO** criar rota, caso de uso ou tabela.
- **NÃO** usar `any`.

## Critérios de Conclusão
1. `pnpm typecheck`, `pnpm lint` e `pnpm test` passam.
2. A API sobe com o `FakeErpService` injetado (`make dev`).
