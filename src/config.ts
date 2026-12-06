import { z } from 'zod';

// Único ponto que lê process.env: o resto do código recebe a config já validada e tipada.
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  OTEL_SERVICE_NAME: z.string().default('case-cell-shop'),
});

export type Config = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Variável vazia (ex.: `${VAR:-}` no docker-compose) vale como ausente e cai no default.
  const defined = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ''));
  return envSchema.parse(defined);
}
