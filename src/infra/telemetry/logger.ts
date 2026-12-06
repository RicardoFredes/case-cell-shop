import { type DestinationStream, type Level, pino } from 'pino';
import { getRequestContext } from '../../shared/http/context/request-context.js';

export type Logger = pino.Logger;

type LoggerOptions = {
  level: Level | 'silent';
  service: string;
  /** Destino alternativo (ex.: captura em testes). Padrão: stdout. */
  destination?: DestinationStream;
};

/**
 * Logger JSON estruturado. O mixin injeta `requestId` e `correlationId` da requisição corrente
 * (AsyncLocalStorage) em toda linha, sem precisar repassar o contexto manualmente.
 */
export function createLogger({ level, service, destination }: LoggerOptions): Logger {
  return pino(
    {
      level,
      base: { service },
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: { level: (label) => ({ level: label }) },
      mixin: () => {
        const context = getRequestContext();
        return context ? { requestId: context.requestId, correlationId: context.correlationId } : {};
      },
      redact: ['headers.authorization', 'headers.cookie', '*.headers.authorization', '*.headers.cookie'],
    },
    destination,
  );
}
