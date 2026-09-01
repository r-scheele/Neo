import { defineConfig } from "@playwright/test";

const e2eAppPort = Number(process.env.PLAYWRIGHT_LAB_APP_PORT ?? 4200);
const e2eLabPort = Number(process.env.PLAYWRIGHT_LAB_PORT ?? 4201);
const e2eLabDatabaseUrl = process.env.NEO_LAB_DATABASE_URL ?? "postgresql://neo:neo@127.0.0.1:5432/neo_lab_e2e";

export default defineConfig({
  testDir: "./e2e",
  timeout: 45_000,
  fullyParallel: false,
  use: {
    baseURL: `http://127.0.0.1:${e2eLabPort}`,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
      ? { launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } }
      : {}),
  },
  webServer: {
    command: "node --import tsx scripts/whatsapp-lab.ts",
    env: {
      NEO_LAB_DATABASE_URL: e2eLabDatabaseUrl,
      NEO_LAB_APP_PORT: String(e2eAppPort),
      NEO_LAB_PORT: String(e2eLabPort),
    },
    url: `http://127.0.0.1:${e2eLabPort}/api/snapshot`,
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
