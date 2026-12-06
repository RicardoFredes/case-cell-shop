import { defineConfig } from 'vitest/config';

// Unit: `.spec.ts` next to the code. Integration: `.test.ts` under `test/` (`createTestApp` client, PGlite/Postgres).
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
          include: ['test/**/*.test.ts'],
          testTimeout: 15_000,
        },
      },
    ],
  },
});
