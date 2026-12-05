import { defineConfig } from 'vitest/config';
import viteConfig from './vite.config.js';

export default defineConfig({
  test: {
    // The clean-room tree (src-next) has its own config; including it here
    // would fail on the @next alias and double-report the same code.
    include: ['tests/**/*.test.{js,jsx}'],
    globals: true,
    setupFiles: ['./tests/setup.js'],
  },
  resolve: {
    alias: viteConfig.resolve.alias,
  },
});
