import { readFileSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// Same constant vite.config.ts injects into the app build: the About section
// reads it, so the test config has to define it too.
const pkg = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
) as { version: string };

export default defineConfig({
  plugins: [react()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  resolve: {
    alias: {
      '@web': fileURLToPath(new URL('./web', import.meta.url)),
      '@': fileURLToPath(new URL('./web', import.meta.url)),
      // The Settings page pulls the licence texts and the About logo straight
      // from the repo root, exactly like the app build does.
      '@root': fileURLToPath(new URL('.', import.meta.url)),
      '@assets': fileURLToPath(new URL('./assets', import.meta.url)),
    },
  },
  test: {
    root: fileURLToPath(new URL('.', import.meta.url)),
    include: ['web/**/*.test.{ts,tsx}'],
    environment: 'jsdom',
    globals: false,
    setupFiles: ['web/test/setup.ts'],
    restoreMocks: true,
    clearMocks: true,
  },
});
