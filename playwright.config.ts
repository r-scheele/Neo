import { defineConfig } from "@playwright/test";

const e2eAppPort = 4200;
const e2eLabPort = 4201;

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
    command: `NEO_LAB_DATABASE_URL=postgresql://neo:neo@127.0.0.1:5432/neo_lab_e2e NEO_LAB_APP_PORT=${e2eAppPort} NEO_LAB_PORT=${e2eLabPort} node --import tsx scripts/whatsapp-lab.ts`,
    url: `http://127.0.0.1:${e2eLabPort}/api/snapshot`,
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
