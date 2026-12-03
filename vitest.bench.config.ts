import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.bench.ts'],
    environment: 'node',
    testTimeout: 600000,
  },
});
