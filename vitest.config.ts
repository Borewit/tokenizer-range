import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/*.test.js'],
    testTimeout: 10000,
    coverage: {
      provider: 'v8',
      include: ['lib/**/*.js'],
      exclude: ['lib/types.js'],
      reporter: ['lcov', 'text'],
      thresholds: {
        lines: 1
      }
    }
  }
});
