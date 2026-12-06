import { existsSync } from 'node:fs';
import { defineConfig } from 'drizzle-kit';

// drizzle-kit runs as a CLI outside the application, so it loads .env on its own.
if (existsSync('.env')) process.loadEnvFile('.env');

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/infra/database/schema.ts',
  out: './src/infra/database/migrations',
  // Only `db:migrate` and `db:studio` need a database; `db:generate` works without DATABASE_URL.
  dbCredentials: { url: process.env.DATABASE_URL ?? '' },
});
