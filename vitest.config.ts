import { defineConfig } from 'vitest/config';

// Unidade: `.spec.ts` ao lado do código. Integração: `.test.ts` em `test/` (app.request, PGlite/Postgres).
export default defineConfig({
  test: {
    passWithNoTests: true,
    projects: [
      {
        test: {
          name: 'unit',
          environment: 'node',
          include: ['src/**/*.spec.ts'],
        },
      },
      {
        test: {
          name: 'integration',
          environment: 'node',
          include: ['test/**/*.test.ts'],
          testTimeout: 15_000,
        },
      },
    ],
  },
});
