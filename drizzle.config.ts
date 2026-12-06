import { existsSync } from 'node:fs';
import { defineConfig } from 'drizzle-kit';

// Ferramenta de linha de comando (drizzle-kit), fora da aplicação: lê o .env por conta própria.
if (existsSync('.env')) process.loadEnvFile('.env');

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/infra/database/schema.ts',
  out: './src/infra/database/migrations',
  // Só `db:migrate` e `db:studio` precisam de banco; `db:generate` funciona sem DATABASE_URL.
  dbCredentials: { url: process.env.DATABASE_URL ?? '' },
});
