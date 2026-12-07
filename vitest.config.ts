import { defineConfig } from 'vitest/config';

// Unit: `.spec.ts` next to the code. Integration: `.test.ts` under `test/integration/` (`createTestApp`
// client, PGlite/Postgres). Helpers shared by both live in `test/helpers/`.
export default defineConfig({
  resolve: { tsconfigPaths: true },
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
          include: ['test/integration/**/*.test.ts'],
          testTimeout: 15_000,
        },
      },
    ],
  },
});
