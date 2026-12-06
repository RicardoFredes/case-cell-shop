import { randomUUID } from 'node:crypto';
import type { Logger } from '@/infra/telemetry/logger.js';
import { ConflictError, NotFoundError } from '@/shared/errors/index.js';
import { ErpInvoiceRejectedError, ErpUnavailableError } from './errors.js';
import type { ErpOperation } from './unstable-erp.service.js';

export const HELD_CALL_OUTCOMES = ['answer', 'reject', 'fail'] as const;

/** `answer` runs the call on the ERP; `reject` and `fail` run nothing. */
export type HeldCallOutcome = (typeof HELD_CALL_OUTCOMES)[number];

export type HeldCall = {
  id: string;
  operation: ErpOperation;
  /** The order the call is about; `null` for catalog calls. */
  orderId: string | null;
  /** ISO 8601. */
  heldAt: string;
  /** `false` once the caller gave up (its signal aborted): the outcome then reaches no one. */
  callerWaiting: boolean;
};

export class ErpHeldCallNotFoundError extends NotFoundError {
  constructor(callId: string) {
    super(`Chamada presa ${callId} não existe ou já foi solta`, { code: 'ERP_HELD_CALL_NOT_FOUND' });
  }
}

export class ErpHeldCallInvalidOutcomeError extends ConflictError {
  constructor(operation: string) {
    super(`Só o createInvoice pode ser rejeitado; esta chamada é ${operation}`, {
      code: 'ERP_HELD_CALL_INVALID_OUTCOME',
    });
  }
}

type Entry = { call: HeldCall; respond: (outcome: HeldCallOutcome) => Promise<void> };

type ErpHeldCallsOptions = {
  logger: Logger;
  now?: () => Date;
  newId?: () => string;
};

/**
 * Calls the simulated ERP is holding until someone picks their outcome (devtools). Unlike a timeout, a held
 * call outlives its caller: releasing it after the caller gave up reproduces an ERP that finishes a call
 * nobody is waiting for. In memory, one per process.
 */
export class ErpHeldCalls {
  // Map keeps insertion order: the oldest call first.
  private readonly calls = new Map<string, Entry>();
  private readonly logger: Logger;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor({ logger, now = () => new Date(), newId = randomUUID }: ErpHeldCallsOptions) {
    this.logger = logger;
    this.now = now;
    this.newId = newId;
  }

  /**
   * Holds `execute` until `release`. The caller gets the outcome while waiting; when its signal aborts it
   * gets the abort reason at once, and the call stays held.
   */
  hold<T>(
    operation: ErpOperation,
    orderId: string | null,
    signal: AbortSignal | undefined,
    execute: () => Promise<T>,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const call: HeldCall = {
        id: this.newId(),
        operation,
        orderId,
        heldAt: this.now().toISOString(),
        callerWaiting: true,
      };
      // Settling a promise the abort already rejected is a no-op: a late outcome reaches no one.
      const respond = async (outcome: HeldCallOutcome) => {
        if (outcome === 'answer') {
          await execute().then(resolve, reject);
          return;
        }
        reject(
          outcome === 'reject'
            ? new ErpInvoiceRejectedError('rejeitado manualmente no ERP simulado')
            : new ErpUnavailableError(operation),
        );
      };
      this.calls.set(call.id, { call, respond });
      signal?.addEventListener(
        'abort',
        () => {
          call.callerWaiting = false;
          reject(signal.reason);
        },
        { once: true },
      );
      this.logger.info(
        { event: 'erp.call_held', callId: call.id, operation, orderId },
        'chamada presa no ERP simulado; aguardando desfecho manual',
      );
    });
  }

  list(): HeldCall[] {
    return [...this.calls.values()].map(({ call }) => ({ ...call }));
  }

  /** Applies the outcome; with `answer`, resolves after the ERP ran the call. */
  async release(callId: string, outcome: HeldCallOutcome): Promise<HeldCall> {
    const entry = this.calls.get(callId);
    if (!entry) throw new ErpHeldCallNotFoundError(callId);
    const { call } = entry;
    if (outcome === 'reject' && call.operation !== 'createInvoice') {
      throw new ErpHeldCallInvalidOutcomeError(call.operation);
    }

    this.calls.delete(callId);
    const released = { ...call };
    this.logger.warn(
      {
        event: 'erp.held_call_released',
        callId,
        operation: call.operation,
        orderId: call.orderId,
        outcome,
        callerWaiting: call.callerWaiting,
      },
      'chamada presa no ERP simulado solta',
    );
    await entry.respond(outcome);
    return released;
  }
}
