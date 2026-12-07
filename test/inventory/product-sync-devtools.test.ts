import { createTestApp } from '@test/helpers/app.js';
import { createTestDatabase } from '@test/helpers/database.js';
import { makeErpDouble, seedProduct } from '@test/helpers/erp.js';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '@/infra/database/client.js';
import { productStock } from '@/modules/inventory/index.js';

const PRODUCT = seedProduct(3);
const ERP_PRODUCT_PATH = `/devtools/erp/products/${PRODUCT.id}`;
const SYNC_PATH = '/devtools/products/sync/run';

type ErpProductBody = { data: { id: string; priceCents: number; stockOnHand: number; updatedAt: string } };
type SyncBody = { data: { applied: number; pages: number } };

describe('product devtools routes: ERP product changes and the sync cycle', () => {
  let database: Database;

  beforeEach(async () => {
    database = await createTestDatabase();
  });
  afterEach(() => database.close());

  const makeSut = () => createTestApp({ database });

  const mirrorRow = async () => {
    const [row] = await database.db
      .select({ onHand: productStock.onHand, unitPriceCents: productStock.unitPriceCents })
      .from(productStock)
      .where(eq(productStock.productId, PRODUCT.id));
    return row;
  };

  describe('invalid input', () => {
    it.each([
      { case: 'no field to change', body: {} },
      { case: 'a negative stock', body: { stockOnHand: -1 } },
      { case: 'a price of zero', body: { priceCents: 0 } },
    ])('returns 422 for $case, leaving the ERP product as it was', async ({ body }) => {
      // Arrange
      const { client, deps } = makeSut();

      // Act
      const res = await client.patch(ERP_PRODUCT_PATH, body);

      // Assert
      expect(res.status).toBe(422);
      expect(await deps.erp.getProductsByIds([PRODUCT.id])).toEqual([PRODUCT]);
    });
  });

  describe('business rules', () => {
    it('returns 404 ERP_PRODUCT_NOT_FOUND for a product the ERP does not have', async () => {
      // Arrange
      const { client } = makeSut();

      // Act
      const res = await client.patch('/devtools/erp/products/nao-existe', { stockOnHand: 1 });

      // Assert
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ code: 'ERP_PRODUCT_NOT_FOUND' });
    });

    it.each([ERP_PRODUCT_PATH, SYNC_PATH])(
      'does not register %s when devtools are off (production)',
      async (path) => {
        // Arrange
        const { app } = createTestApp({ database, devtools: false });

        // Act
        const res = await app.request(path, { method: path === SYNC_PATH ? 'POST' : 'PATCH' });

        // Assert
        expect(res.status).toBe(404);
      },
    );
  });

  describe('dependency failures', () => {
    it('answers 200 with nothing applied when the ERP fails during the cycle', async () => {
      // Arrange
      const erp = makeErpDouble({
        listProductsUpdatedSince: async () => {
          throw new Error('ERP fora do ar');
        },
      });
      const { client, lines } = createTestApp({ database, erp });

      // Act
      const res = await client.post<SyncBody>(SYNC_PATH, undefined);

      // Assert
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ applied: 0, pages: 0 });
      expect(lines).toContainEqual(expect.objectContaining({ event: 'products.sync_failed' }));
    });
  });

  describe('happy path', () => {
    it('changes the ERP product, which the store only sees after a sync cycle', async () => {
      // Arrange
      const { client } = makeSut();
      await client.post(SYNC_PATH, undefined);
      const newPrice = PRODUCT.priceCents + 1000;

      // Act
      const patched = await client.patch<ErpProductBody>(ERP_PRODUCT_PATH, {
        priceCents: newPrice,
        stockOnHand: 7,
      });
      const beforeSync = await mirrorRow();
      const synced = await client.post<SyncBody>(SYNC_PATH, undefined);

      // Assert
      expect(patched.status).toBe(200);
      expect(patched.body.data).toMatchObject({ id: PRODUCT.id, priceCents: newPrice, stockOnHand: 7 });
      expect(beforeSync).toEqual({ onHand: PRODUCT.stockOnHand, unitPriceCents: PRODUCT.priceCents });
      expect(synced.body.data).toEqual({ applied: 1, pages: 1 });
      expect(await mirrorRow()).toEqual({ onHand: 7, unitPriceCents: newPrice });
    });
  });
});
