import { type DestinationStream, type Level, pino } from 'pino';
import { getRequestContext } from '../../shared/http/context/request-context.js';

export type Logger = pino.Logger;

type LoggerOptions = {
  level: Level | 'silent';
  service: string;
  /** Alternative destination (e.g. capture in tests). Defaults to stdout. */
  destination?: DestinationStream;
};

/**
 * The mixin injects the current request's `requestId` and `correlationId` (AsyncLocalStorage) into every
 * line, so the context never has to be passed around by hand.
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
