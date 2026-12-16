import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "tests/e2e",
  webServer: {
    command: "bun run dev",
    port: 5173,
    reuseExistingServer: true,
    // E2E tests never reach the real short-code service (codes.sleap.ai).
    env: { SLEAP_CODES_URL: "off" },
  },
  use: {
    baseURL: "http://localhost:5173",
  },
});
