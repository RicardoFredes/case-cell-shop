import { AsyncLocalStorage } from 'node:async_hooks';

export type RequestContext = {
  /** Identifica esta requisição neste serviço. */
  requestId: string;
  /** Identifica a jornada inteira entre serviços (vem do cliente ou nasce aqui). */
  correlationId: string;
};

const storage = new AsyncLocalStorage<RequestContext>();

/** Executa `fn` com o contexto disponível para todo código assíncrono disparado a partir dele. */
export function runWithRequestContext<T>(context: RequestContext, fn: () => T): T {
  return storage.run(context, fn);
}

/** Contexto da requisição corrente, ou `undefined` fora de uma requisição (ex.: worker, boot). */
export function getRequestContext(): RequestContext | undefined {
  return storage.getStore();
}
