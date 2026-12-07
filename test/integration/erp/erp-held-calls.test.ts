import { randomUUID } from 'node:crypto';
import { createTestApp } from '@test/helpers/app.js';
import { createTestLogger } from '@test/helpers/logger.js';
import { describe, expect, it } from 'vitest';
import {
  ErpFaultSettings,
  ErpHeldCalls,
  type ErpOperation,
  FakeErpService,
  HEALTHY_ERP_FAULTS,
  type HeldCall,
  UnstableErpService,
} from '@/infra/erp/index.js';

const HELD_CALLS_PATH = '/devtools/erp/held-calls';

type ListBody = { data: { items: HeldCall[] } };

describe('ERP held calls devtools routes', () => {
  /** The app's ERP is the decorator around the fake, sharing the held calls the routes release. */
  const makeSut = () => {
    const { logger } = createTestLogger();
    const erpFaults = new ErpFaultSettings({ logger });
    const erpHeldCalls = new ErpHeldCalls({ logger });
    const erp = new UnstableErpService({
      inner: new FakeErpService(),
      faults: erpFaults,
      heldCalls: erpHeldCalls,
      logger,
    });
    const app = createTestApp({ erp, erpFaults, erpHeldCalls });
    /** Holds every call of `operation`, then makes one; the call stays pending until released. */
    const holdOne = (operation: ErpOperation, call: (orderId: string) => Promise<unknown>) => {
      const orderId = randomUUID();
      erpFaults.update({ ...HEALTHY_ERP_FAULTS, holdRate: 1, operations: [operation] });
      call(orderId).catch(() => {});
      return orderId;
    };
    const holdInvoice = () =>
      holdOne('createInvoice', (orderId) =>
        erp.createInvoice({ orderId, items: [], totalCents: 0, currency: 'BRL' }),
      );
    const holdLookup = () => holdOne('findInvoiceByOrderId', (orderId) => erp.findInvoiceByOrderId(orderId));
    return { ...app, holdInvoice, holdLookup };
  };

  const releasePath = (callId: string) => `${HELD_CALLS_PATH}/${callId}/release`;

  describe('invalid input', () => {
    it('returns 422 for an unknown outcome', async () => {
      // Arrange
      const { client } = makeSut();

      // Act
      const res = await client.post(releasePath(randomUUID()), { outcome: 'maybe' });

      // Assert
      expect(res.status).toBe(422);
    });
  });

  describe('business rules', () => {
    it('returns 404 ERP_HELD_CALL_NOT_FOUND for a call that is not held', async () => {
      // Arrange
      const { client } = makeSut();

      // Act
      const res = await client.post(releasePath(randomUUID()), { outcome: 'answer' });

      // Assert
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ code: 'ERP_HELD_CALL_NOT_FOUND' });
    });

    it('returns 409 ERP_HELD_CALL_INVALID_OUTCOME when rejecting a call that is not createInvoice', async () => {
      // Arrange
      const { client, holdLookup } = makeSut();
      holdLookup();
      const [call] = (await client.get<ListBody>(HELD_CALLS_PATH)).body.data.items;

      // Act
      const res = await client.post(releasePath(call?.id ?? ''), { outcome: 'reject' });

      // Assert
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'ERP_HELD_CALL_INVALID_OUTCOME' });
    });
  });

  describe('happy path', () => {
    it('lists a held createInvoice with its order and drops it once released', async () => {
      // Arrange
      const { client, holdInvoice } = makeSut();
      const orderId = holdInvoice();
      const listed = await client.get<ListBody>(HELD_CALLS_PATH);
      const [call] = listed.body.data.items;

      // Act
      const res = await client.post(releasePath(call?.id ?? ''), { outcome: 'fail' });

      // Assert
      expect(call).toMatchObject({ operation: 'createInvoice', orderId, callerWaiting: true });
      expect(res.status).toBe(200);
      expect((await client.get<ListBody>(HELD_CALLS_PATH)).body.data.items).toEqual([]);
    });
  });
});
