// Build entry for the clean-room web layer (src-next/). The legacy app keeps
// using vite.config.js; nothing here is loaded by it.
import { fileURLToPath, URL } from 'node:url';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';

const root = fileURLToPath(new URL('./src-next', import.meta.url));
const version = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version as string;

export default defineConfig({
  define: { __NEXT_VERSION__: JSON.stringify(version) },
  root,
  // Relative asset paths: the host serves the bundle from app:// or
  // fpapp:// and the path depth is not guaranteed.
  base: './',
  plugins: [react()],
  build: {
    outDir: fileURLToPath(new URL('./dist-next', import.meta.url)),
    emptyOutDir: true,
    target: 'es2022',
    minify: 'terser',
    terserOptions: { compress: { passes: 2, drop_console: false }, mangle: true },
    cssMinify: 'lightningcss',
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/react') || id.includes('node_modules/scheduler')) {
            return 'react';
          }
          return undefined;
        },
      },
    },
  },
  resolve: {
    alias: { '@next': root },
  },
  server: { port: 5174, strictPort: true },
});
