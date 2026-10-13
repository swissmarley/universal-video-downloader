import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/unit/**/*.test.ts', 'tests/integration/**/*.test.ts'],
    // "._*" are AppleDouble sidecars that macOS writes on exFAT/FAT volumes; they are
    // binary junk that happens to match the test glob.
    exclude: ['**/node_modules/**', '**/dist/**', '**/dist-e2e/**', '**/._*'],
    environment: 'node',
    // DOM tests opt in per file with an "@vitest-environment happy-dom" comment.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    restoreMocks: true,
  },
});
