import { createLogger } from '../../src/infra/telemetry/logger.js';

export type LogLine = Record<string, unknown> & { level: string; message?: string; msg?: string };

/** Logger real (pino) que grava as linhas JSON em memória para asserções. */
export function createTestLogger(level: 'trace' | 'debug' | 'info' = 'debug') {
  const lines: LogLine[] = [];
  const logger = createLogger({
    level,
    service: 'test',
    destination: { write: (chunk: string) => lines.push(JSON.parse(chunk) as LogLine) },
  });
  return { logger, lines };
}
