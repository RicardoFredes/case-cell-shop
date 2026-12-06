import { z } from 'zod';

// Único ponto que lê process.env: o resto do código recebe a config já validada e tipada.
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  OTEL_SERVICE_NAME: z.string().default('case-cell-shop'),
  // Sem DATABASE_URL a aplicação usa PGlite em memória (dev sem Docker e testes).
  DATABASE_URL: z
    .string()
    .regex(/^postgres(ql)?:\/\//, 'DATABASE_URL deve ser uma URL postgres://')
    .optional(),
  DB_POOL_MAX: z.coerce.number().int().positive().default(10),
  DB_CONNECTION_TIMEOUT_MS: z.coerce.number().int().positive().default(2_000),
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().positive().default(5_000),
  DB_PING_TIMEOUT_MS: z.coerce.number().int().positive().default(1_000),
  // Prazo da vitrine para ler o catálogo no ERP; estourou, a resposta é 503 (nunca requisição pendurada).
  ERP_CATALOG_TIMEOUT_MS: z.coerce.number().int().positive().default(1_500),
  // Prazo do checkout para confirmar preços no ERP; estourou, a resposta é 503 e nada é reservado.
  ERP_PRICING_TIMEOUT_MS: z.coerce.number().int().positive().default(1_500),
});

export type Config = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Variável vazia (ex.: `${VAR:-}` no docker-compose) vale como ausente e cai no default.
  const defined = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ''));
  return envSchema.parse(defined);
}
