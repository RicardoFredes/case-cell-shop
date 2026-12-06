import { AsyncLocalStorage } from 'node:async_hooks';

export type RequestContext = {
  /** Identifies this request within this service. */
  requestId: string;
  /** Identifies the whole cross-service journey (comes from the client or is created here). */
  correlationId: string;
};

const storage = new AsyncLocalStorage<RequestContext>();

/** The context stays available to all async code started from `fn`. */
export function runWithRequestContext<T>(context: RequestContext, fn: () => T): T {
  return storage.run(context, fn);
}

/** `undefined` outside a request (e.g. worker, boot). */
export function getRequestContext(): RequestContext | undefined {
  return storage.getStore();
}

/** For code that only runs inside a request (routes, HTTP helpers): a missing context is a wiring bug. */
export function requireRequestContext(): RequestContext {
  const context = storage.getStore();
  if (!context) throw new Error('Contexto da requisição ausente: código de requisição chamado fora dela');
  return context;
}
