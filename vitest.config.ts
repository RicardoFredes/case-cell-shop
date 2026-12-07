import { defineConfig } from 'vitest/config';

// Unit: `.spec.ts` next to the code. Integration: `.test.ts` under `test/integration/` (`createTestApp`
// client, PGlite/Postgres). Helpers shared by both live in `test/helpers/`.
export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    passWithNoTests: true,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      // Wiring and entry points have no rule of their own, and the fake ERP stands in for the real one.
      exclude: [
        'src/**/*.spec.ts',
        'src/composition/**',
        'src/server.ts',
        'src/worker.ts',
        'src/worker-app.ts',
        'src/seed.ts',
        'src/infra/erp/fake-erp.service.ts',
      ],
      reporter: ['text-summary', 'html'],
    },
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
          include: ['test/integration/**/*.test.ts'],
          testTimeout: 15_000,
        },
      },
    ],
  },
});
