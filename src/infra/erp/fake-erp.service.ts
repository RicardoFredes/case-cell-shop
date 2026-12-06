import { CATALOG_SEED } from './catalog.seed.js';
import type { ErpCallOptions, ErpProduct, ErpService } from './erp.service.js';

/** Cópia profunda o suficiente para o formato do produto (inclui `attributes` e `images`). */
function copyProduct(product: ErpProduct): ErpProduct {
  return {
    ...product,
    attributes: { ...product.attributes },
    images: product.images.map((image) => ({ ...image })),
  };
}

/** O que um teste pode mudar num produto; `id` é fixo e `updatedAt` é calculado. */
export type ErpProductChanges = Partial<Omit<ErpProduct, 'id' | 'updatedAt'>>;

type FakeErpOptions = {
  /** Relógio usado no `updatedAt` de `updateProduct`. */
  now?: () => Date;
};

/**
 * ERP em memória, injetado no lugar do ERP real. Responde na hora e sem falhas.
 * TODO: a simulação de latência, timeout e erros entra no passo "ERP instável".
 */
export class FakeErpService implements ErpService {
  // Map preserva a ordem de inserção: a listagem continua estável depois de updateProduct.
  private readonly products: Map<string, ErpProduct>;
  private readonly now: () => Date;

  constructor(
    products: readonly ErpProduct[] = CATALOG_SEED,
    { now = () => new Date() }: FakeErpOptions = {},
  ) {
    this.products = new Map(products.map((product) => [product.id, copyProduct(product)]));
    this.now = now;
  }

  async listProducts({ page, limit }: { page: number; limit: number }, options?: ErpCallOptions) {
    options?.signal?.throwIfAborted();
    const start = (page - 1) * limit;
    return {
      items: [...this.products.values()].slice(start, start + limit).map(copyProduct),
      totalItems: this.products.size,
    };
  }

  async getProductsByIds(ids: string[], options?: ErpCallOptions) {
    options?.signal?.throwIfAborted();
    return ids.flatMap((id) => {
      const product = this.products.get(id);
      return product ? [copyProduct(product)] : [];
    });
  }

  /**
   * Só do fake (fora do contrato `ErpService`): simula uma mudança feita no ERP, como um novo preço,
   * para testes de integração. Devolve o produto atualizado.
   */
  updateProduct(id: string, changes: ErpProductChanges): ErpProduct {
    const current = this.products.get(id);
    if (!current) throw new Error(`Produto ${id} não existe no ERP fake`);
    const updated = copyProduct({ ...current, ...changes, id, updatedAt: this.now().toISOString() });
    this.products.set(id, updated);
    return copyProduct(updated);
  }
}
