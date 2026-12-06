import { CATALOG_SEED } from './catalog.seed.js';
import type { ErpCallOptions, ErpProduct, ErpService } from './erp.service.js';

/**
 * ERP em memória, injetado no lugar do ERP real. Responde na hora e sem falhas.
 * TODO: a simulação de latência, timeout e erros entra no passo "ERP instável".
 */
export class FakeErpService implements ErpService {
  private readonly products: readonly ErpProduct[];
  private readonly byId: ReadonlyMap<string, ErpProduct>;

  constructor(products: readonly ErpProduct[] = CATALOG_SEED) {
    this.products = products.map((product) => ({ ...product }));
    this.byId = new Map(this.products.map((product) => [product.id, product]));
  }

  async listProducts({ page, limit }: { page: number; limit: number }, options?: ErpCallOptions) {
    options?.signal?.throwIfAborted();
    const start = (page - 1) * limit;
    return {
      items: this.products.slice(start, start + limit).map((product) => ({ ...product })),
      totalItems: this.products.length,
    };
  }

  async getProductsByIds(ids: string[], options?: ErpCallOptions) {
    options?.signal?.throwIfAborted();
    return ids.flatMap((id) => {
      const product = this.byId.get(id);
      return product ? [{ ...product }] : [];
    });
  }
}
