---
name: testing
description: Write, review or refactor unit and integration tests in the case-cell-shop service with makeSut, input builders, Arrange-Act-Assert blocks and error cases before the happy path. Use whenever a test is created or changed, including the commented tests written before an implementation.
---

# Testes no case-cell-shop

Padrão de escrita de testes deste projeto, válido para qualquer agente (Claude Code, Codex, Cursor,
Copilot, Gemini) e para pessoas. A decisão de onde cada teste fica está em `prompts/05-convencao-testes.md`.

## 1. Onde fica cada teste

| Tipo | Onde | O que é |
|---|---|---|
| Unidade | `src/**/<arquivo>.spec.ts`, ao lado do arquivo testado | Uma classe ou função isolada, com dublês. Sem app HTTP, banco, rede, arquivo ou `process.env`. |
| Integração | `test/integration/<área>/*.test.ts` (`test/integration/http/`, `test/integration/products/`...) | Atravessa camadas: requisições pelo `client` do `createTestApp`, SQL real no PGlite ou no PostgreSQL. |
| Helpers | `test/helpers/` | `createTestApp`, `createTestClient`, `createTestDatabase`, `createTestLogger`, e todo builder ou dublê repetido em 2+ arquivos de teste. Importe com `@test/helpers/<arquivo>.js` e o código com `@/`, nunca com `../`. |

- Nomes de `describe`/`it` em inglês, **sem** o prefixo "should": `'returns 503 when the ERP times out'`.
- Comentários dentro do teste em inglês, como os rótulos `// Arrange`, `// Act` e `// Assert`.

## 2. Fluxo de trabalho

1. Escreva os testes do passo **comentados** e peça revisão antes de implementar.
2. Implemente em fatias: cada fatia descomenta os testes que cobre e vira um commit com
   `pnpm typecheck && pnpm lint && pnpm test` passando. Nenhum commit deixa teste falhando.
3. Refatorar teste nunca muda o que ele verifica: só estrutura, nomes de variáveis e helpers.

## 3. Estrutura de todo arquivo de teste

### `makeSut`
- Uma factory `makeSut(overrides?)` por arquivo cria o objeto testado (SUT, *system under test*) e os
  dublês das dependências, e devolve tudo num objeto tipado (`SutTypes`).
- Os overrides trocam só a dependência que o cenário precisa variar.
- Função pura sem dependências (ex.: `loadConfig`, `buildPaginationMeta`) dispensa `makeSut`: o SUT é a
  própria função. Use `makeSut` quando houver construção, dependências ou estado a montar.
- Na integração, `createTestApp(overrides?)` (`test/helpers/app.ts`) faz o papel de `makeSut`: troca só a
  infraestrutura (as dependências de `createUseCases` e o `database`), monta os casos de uso e a app com as dependências padrão de teste (logger de teste, banco saudável,
  `FakeErpService`) e devolve `{ app, client, lines, deps }`. Dependência que o teste precisa controlar é
  criada no próprio teste e passada no override (ex.: `const erp = new FakeErpService(); createTestApp({ erp })`).

### Cliente HTTP dos testes (`client`)
- Toda requisição de teste passa pelo `client` (`test/helpers/client.ts`), nunca por `app.request()`:
  `client.get<T>(path, { headers })` e `client.post<T>(path, body, { headers })` devolvem
  `{ status, headers, body }`, com o corpo já lido (JSON, inclusive `problem+json`, ou texto) e tipado
  pelo genérico: `const { body } = await client.get<ProductsBody>('/products')`, sem `await res.json()`
  nem cast. O `post` serializa o corpo e põe o `content-type`.
- O `client` é o único ponto dos testes de rota que conhece o framework HTTP: trocar o Hono muda só o
  `send()` dele. O `app` fica só para quem registra uma rota de teste (ex.: `app.get('/probe', ...)`).
- Método novo (`put`, `delete`...) entra no `client` quando o primeiro teste precisar.

### Builders de entrada
- `make<Algo>Input(overrides)` devolve uma entrada **válida** por padrão.
- No caso de erro, mude **só** o campo que provoca aquele erro.

### Arrange, Act, Assert
- Todo teste tem os três blocos marcados com `// Arrange`, `// Act` e `// Assert`.
- Um comportamento por teste.
- Sem `if`/`switch` no teste. Tabela de casos vira `it.each`; laço só para gerar carga em teste de
  concorrência.

### Ordem dos cenários dentro de cada `describe`
1. Entrada inválida (validação, limites).
2. Regra de negócio (não encontrado, conflito, sem estoque).
3. Falha de dependência (erro, timeout, indisponibilidade).
4. Casos de borda (lista vazia, valor limite, idempotência).
5. **Caminho feliz, sempre por último.**

Nos casos de erro, prove também que o efeito seguinte **não** aconteceu
(`expect(orderRepository.placeOrder).not.toHaveBeenCalled()`).

## 4. Dublês

- **Unidade:** dublês tipados pelo contrato (porta), nunca `vi.fn()` solto:
  ```ts
  const placeOrder = vi.fn<OrderRepository['placeOrder']>().mockResolvedValue(makePlacedOrder());
  ```
  Se o contrato mudar, o typecheck quebra o teste.
- Prefira stub (devolve dado) para consultas; use spy (`toHaveBeenCalledWith`) só para verificar a
  chamada a uma fronteira (repositório, ERP, fila). Nunca verifique detalhe interno.
- **Integração:** use as implementações em memória reais, injetadas pelo `createTestApp`. Para mudar o
  estado do ERP, crie o `FakeErpService` no teste, injete com `createTestApp({ erp })` e chame
  `erp.updateProduct(id, changes)`. Para falhas que o fake ainda não
  simula, injete um dublê que implementa `ErpService`.

## 5. Tempo, aleatoriedade e concorrência

- Relógio, ids e aleatoriedade entram pelo construtor (`now`, `random`); nada de `Date.now()` ou
  `Math.random()` direto no código testado.
- Espera e timeout com `vi.useFakeTimers()`. Nenhum teste lento.
- Concorrência com concorrência real (`Promise.all`) e asserção da invariante (ex.: estoque nunca
  negativo). A mesma suíte roda em PostgreSQL real com `TEST_DATABASE_URL`
  (`describe.runIf(process.env.TEST_DATABASE_URL)`), porque o PGlite atende uma conexão por vez.

## 6. O que não testar

- Dado de demo (quantidades da seed, textos de exemplo).
- Detalhe interno (método privado, ordem de chamadas internas).
- O framework (Hono, Drizzle, zod) em si; teste o contrato que a gente define com eles.

## 7. Exemplo de unidade

```ts
import { describe, expect, it, vi } from 'vitest';
import type { ErpService } from '../../../infra/erp/index.js';
import { PricingUnavailableError, ProductNotFoundError } from '../errors.js';
import type { OrderRepository } from './place-order.use-case.js';
import { PlaceOrderUseCase } from './place-order.use-case.js';

type SutTypes = {
  sut: PlaceOrderUseCase;
  getProductsByIds: ReturnType<typeof vi.fn<ErpService['getProductsByIds']>>;
  placeOrder: ReturnType<typeof vi.fn<OrderRepository['placeOrder']>>;
};

const makePlaceOrderInput = (overrides: Partial<PlaceOrderInput> = {}): PlaceOrderInput => ({
  items: [{ productId: 'p1', quantity: 2 }],
  ...overrides,
});

const makeSut = (): SutTypes => {
  const getProductsByIds = vi.fn<ErpService['getProductsByIds']>().mockResolvedValue([makeErpProduct()]);
  const placeOrder = vi.fn<OrderRepository['placeOrder']>().mockResolvedValue(makePlacedOrder());
  const sut = new PlaceOrderUseCase({ erp: { getProductsByIds }, orders: { placeOrder } });
  return { sut, getProductsByIds, placeOrder };
};

describe('PlaceOrderUseCase', () => {
  it('rejects a product missing in the ERP without touching the stock', async () => {
    // Arrange
    const { sut, getProductsByIds, placeOrder } = makeSut();
    getProductsByIds.mockResolvedValue([]);

    // Act
    const promise = sut.execute(makePlaceOrderInput());

    // Assert
    await expect(promise).rejects.toBeInstanceOf(ProductNotFoundError);
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it('fails with PricingUnavailableError when the ERP is down', async () => {
    // Arrange
    const { sut, getProductsByIds, placeOrder } = makeSut();
    getProductsByIds.mockRejectedValue(new Error('ERP fora'));

    // Act
    const promise = sut.execute(makePlaceOrderInput());

    // Assert
    await expect(promise).rejects.toBeInstanceOf(PricingUnavailableError);
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it('reserves the order with the price read from the ERP', async () => {
    // Arrange
    const { sut, placeOrder } = makeSut();

    // Act
    const result = await sut.execute(makePlaceOrderInput());

    // Assert
    expect(placeOrder).toHaveBeenCalledWith(
      expect.objectContaining({ items: [{ productId: 'p1', quantity: 2, unitPriceCents: 4990 }] }),
    );
    expect(result.status).toBe('PENDING');
  });
});
```

## 8. Exemplo de integração

```ts
describe('GET /products', () => {
  it('returns 422 when limit is above 100', async () => {
    // Arrange
    const { client } = createTestApp();

    // Act
    const res = await client.get('/products?limit=101');

    // Assert
    expect(res.status).toBe(422);
  });

  it('lists products with price from the ERP and stock from the database', async () => {
    // Arrange
    const erp = new FakeErpService();
    erp.updateProduct('case-iphone-15-silicone', { priceCents: 5990 });
    const { client } = createTestApp({ erp });

    // Act
    const res = await client.get<ProductsBody>('/products');

    // Assert
    expect(res.status).toBe(200);
    expect(res.body.data.items[0]).toMatchObject({ priceCents: 5990 });
  });
});
```

## 9. Checklist antes de pedir revisão

- [ ] Arquivo no lugar certo (`.spec.ts` ao lado do código ou `test/integration/<área>/*.test.ts`).
- [ ] `makeSut` (ou `createTestApp`) e builders de entrada; nada de setup duplicado entre testes.
- [ ] Todo teste com `// Arrange`, `// Act`, `// Assert` e um comportamento só.
- [ ] Erros e bordas antes; caminho feliz por último.
- [ ] Casos de erro verificam que o efeito seguinte não aconteceu.
- [ ] Dublês tipados pelo contrato; sem I/O real nos testes de unidade.
- [ ] Sem espera real, sem relógio global, sem dependência de ordem entre testes.
- [ ] Nomes em inglês, sem "should".
