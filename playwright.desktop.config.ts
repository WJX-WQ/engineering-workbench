import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './desktop-tests',
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 12_000 },
  reporter: 'list',
  outputDir: 'test-results/desktop-runs',
});
