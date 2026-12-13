import { defineConfig, devices } from '@playwright/test';

/**
 * End-to-end tests run against a small cluster: two server instances (sharing Postgres and
 * Redis from docker compose) and a Vite dev server proxying to the first one. Ports differ from
 * `npm run dev` so both can run at the same time.
 */
const WEB_PORT = 5174;
const reuseExistingServer = !process.env.CI;

const server = (port: number) => ({
  command: 'npm run start -w @collab/server',
  url: `http://localhost:${port}/healthz`,
  env: {
    PORT: String(port),
    CORS_ORIGINS: `http://localhost:${WEB_PORT}`,
    ANTI_ENTROPY_MS: '2000',
    LOG_LEVEL: 'warn',
  },
  reuseExistingServer,
  timeout: 60_000,
});

export default defineConfig({
  testDir: './e2e',
  timeout: 30_000,
  expect: { timeout: 8_000 },
  fullyParallel: true,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? 'github' : 'list',
  use: {
    baseURL: `http://localhost:${WEB_PORT}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    server(4001),
    server(4002),
    {
      // --bypass-lock lets this run next to a regular `npm run dev`.
      command: 'npm run dev -w @collab/web -- --bypass-lock',
      url: `http://localhost:${WEB_PORT}`,
      env: { VITE_SERVER_PORT: '4001', WEB_PORT: String(WEB_PORT) },
      reuseExistingServer,
      timeout: 60_000,
    },
  ],
});
