import { defineConfig } from '@playwright/test';

/**
 * End-to-end tests: real Chromium with the built extension loaded, against local fixture
 * pages. Run with `npm run test:e2e`, which builds dist-e2e/ first.
 */
export default defineConfig({
  testDir: 'tests/e2e',
  // "._*" are AppleDouble sidecars macOS creates on exFAT/FAT volumes.
  testIgnore: ['**/._*'],
  testMatch: /.*\.e2e\.ts$/,
  // One browser with one extension instance per test; tests share nothing.
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  retries: 0,
  reporter: [['list']],
  outputDir: 'test-results',
});
