import { CATALOG_SEED } from './catalog.seed.js';
import type { ErpCallOptions, ErpProduct, ErpService } from './erp.service.js';

/** What a test may change on a product; `id` is fixed and `updatedAt` is computed. */
export type ErpProductChanges = Partial<Omit<ErpProduct, 'id' | 'updatedAt'>>;

type FakeErpOptions = {
  /** Clock used for the `updatedAt` set by `updateProduct`. */
  now?: () => Date;
};

/**
 * In-memory ERP injected in place of the real one. Answers instantly and never fails.
 * TODO: simulate latency, timeouts and errors.
 */
export class FakeErpService implements ErpService {
  // Map keeps insertion order, so listing stays stable after updateProduct. Products go in and out as
  // clones, like a remote ERP: no caller can mutate the fake's state through a returned object.
  private readonly products: Map<string, ErpProduct>;
  private readonly now: () => Date;

  constructor(
    products: readonly ErpProduct[] = CATALOG_SEED,
    { now = () => new Date() }: FakeErpOptions = {},
  ) {
    this.products = new Map(products.map((product) => [product.id, structuredClone(product)]));
    this.now = now;
  }

  async listProducts({ page, limit }: { page: number; limit: number }, options?: ErpCallOptions) {
    options?.signal?.throwIfAborted();
    const start = (page - 1) * limit;
    return {
      items: [...this.products.values()]
        .slice(start, start + limit)
        .map((product) => structuredClone(product)),
      totalItems: this.products.size,
    };
  }

  async getProductsByIds(ids: string[], options?: ErpCallOptions) {
    options?.signal?.throwIfAborted();
    return ids.flatMap((id) => {
      const product = this.products.get(id);
      return product ? [structuredClone(product)] : [];
    });
  }

  /**
   * Fake-only (outside the `ErpService` contract): simulates a change made in the ERP, such as a new price,
   * for integration tests. Returns the updated product.
   */
  updateProduct(id: string, changes: ErpProductChanges): ErpProduct {
    const current = this.products.get(id);
    if (!current) throw new Error(`Produto ${id} não existe no ERP fake`);
    const updated = structuredClone({ ...current, ...changes, id, updatedAt: this.now().toISOString() });
    this.products.set(id, updated);
    return structuredClone(updated);
  }
}
