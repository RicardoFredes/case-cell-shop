import { createLogger } from '../../src/infra/telemetry/logger.js';

export type LogLine = Record<string, unknown> & { level: string; message?: string; msg?: string };

/** Real (pino) logger that keeps the JSON lines in memory for assertions. */
export function createTestLogger(level: 'trace' | 'debug' | 'info' = 'debug') {
  const lines: LogLine[] = [];
  const logger = createLogger({
    level,
    service: 'test',
    destination: { write: (chunk: string) => lines.push(JSON.parse(chunk) as LogLine) },
  });
  return { logger, lines };
}
