import { fileURLToPath, URL } from 'node:url';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

const version = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version as string;

export default defineConfig({
  define: { __NEXT_VERSION__: JSON.stringify(version) },
  plugins: [react()],
  resolve: {
    alias: { '@next': fileURLToPath(new URL('./src-next', import.meta.url)) },
  },
  test: {
    root: fileURLToPath(new URL('.', import.meta.url)),
    include: ['src-next/**/*.test.{ts,tsx}'],
    environment: 'jsdom',
    globals: false,
    setupFiles: ['src-next/test/setup.ts'],
    restoreMocks: true,
    clearMocks: true,
  },
});
