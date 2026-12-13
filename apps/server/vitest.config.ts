import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    env: { LOG_LEVEL: process.env.LOG_LEVEL ?? 'silent' },
    // Integration tests against Postgres/Redis share one database; keep files sequential.
    fileParallelism: false,
    testTimeout: 15_000,
  },
});
