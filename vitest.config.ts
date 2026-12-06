import { defineConfig } from 'vitest/config';
import viteConfig from './vite.config';

export default defineConfig({
  test: {
    // The clean-room tree (web) has its own config; including it here
    // would fail on the @web alias and double-report the same code.
    include: ['tests/**/*.test.{ts,tsx}'],
    globals: true,
    setupFiles: ['./tests/setup.ts'],
  },
  resolve: {
    alias: viteConfig.resolve.alias,
  },
});
