import { defineConfig, devices } from '@playwright/test';

// Standalone entry point for the same spec in playwright.config.ts, without app cleanup or auth.
export default defineConfig({
  testDir: '.',
  testMatch: 'artifact-preview-text.spec.ts',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  timeout: 30_000,
  use: { ...devices['Desktop Chrome'] },
});
