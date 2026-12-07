import { createTestApp } from '@test/helpers/app.js';
import { createTestDatabase } from '@test/helpers/database.js';
import { createTestLogger } from '@test/helpers/logger.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '@/infra/database/client.js';
import {
  ErpFaultSettings,
  type ErpFaults,
  ErpHeldCalls,
  FakeErpService,
  HEALTHY_ERP_FAULTS,
  UnstableErpService,
} from '@/infra/erp/index.js';

const FAULTS_PATH = '/devtools/erp/faults';

type FaultsBody = { data: ErpFaults };

describe('ERP faults devtools routes', () => {
  let database: Database;

  beforeEach(async () => {
    database = await createTestDatabase();
  });
  afterEach(() => database.close());

  /** The app's ERP is the decorator around the fake, sharing the settings the route changes. */
  const makeSut = ({ devtools = true }: { devtools?: boolean } = {}) => {
    const { logger } = createTestLogger();
    const erpFaults = new ErpFaultSettings({ logger });
    const erp = new UnstableErpService({
      inner: new FakeErpService(),
      faults: erpFaults,
      heldCalls: new ErpHeldCalls({ logger }),
      logger,
    });
    return createTestApp({ database, erp, erpFaults, devtools });
  };

  describe('invalid input', () => {
    it.each([
      { case: 'a rate above 1', body: { failureRate: 1.5 } },
      { case: 'rates adding up to more than 1', body: { failureRate: 0.6, hangRate: 0.6 } },
      { case: 'an unknown operation', body: { operations: ['deleteEverything'] } },
    ])('returns 422 for $case', async ({ body }) => {
      // Arrange
      const { client } = makeSut();

      // Act
      const res = await client.put(FAULTS_PATH, body);

      // Assert
      expect(res.status).toBe(422);
      expect((await client.get<FaultsBody>(FAULTS_PATH)).body.data).toEqual(HEALTHY_ERP_FAULTS);
    });
  });

  describe('business rules', () => {
    it('returns 404 for an unknown scenario', async () => {
      // Arrange
      const { client } = makeSut();

      // Act
      const res = await client.put(`${FAULTS_PATH}/scenarios/apocalypse`, {});

      // Assert
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ code: 'ERP_SCENARIO_NOT_FOUND' });
    });
  });

  describe('edge cases', () => {
    it('does not exist without devtools (production)', async () => {
      // Arrange
      const { client } = makeSut({ devtools: false });

      // Act
      const res = await client.get(FAULTS_PATH);

      // Assert
      expect(res.status).toBe(404);
    });
  });

  describe('happy path', () => {
    it('takes the storefront down with the `down` scenario and back up with DELETE', async () => {
      // Arrange
      const { client } = makeSut();
      await client.put(`${FAULTS_PATH}/scenarios/down`, {});
      // Another page: the storefront backs off refreshing a key that just failed, and page 1 never did.
      const down = await client.get('/products?page=2');

      // Act
      const reset = await client.delete<FaultsBody>(FAULTS_PATH);
      const up = await client.get('/products');

      // Assert
      expect(down.status).toBe(503);
      expect(reset.status).toBe(200);
      expect(reset.body.data).toEqual(HEALTHY_ERP_FAULTS);
      expect(up.status).toBe(200);
    });

    it('stores a configuration with PUT and returns it on GET, filling missing fields as healthy', async () => {
      // Arrange
      const { client } = makeSut();
      const body = { latencyMs: 300, hangRate: 0.25, operations: ['createInvoice'] };

      // Act
      const put = await client.put(FAULTS_PATH, body);
      const get = await client.get<FaultsBody>(FAULTS_PATH);

      // Assert
      expect(put.status).toBe(200);
      expect(get.body.data).toEqual({ ...HEALTHY_ERP_FAULTS, ...body });
    });
  });
});
