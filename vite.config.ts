import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { execSync } from 'child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Build version — same rule as scripts/bundle.sh / build-ipad.sh:
// <pkg.version> on an exact git tag, otherwise <pkg.version>-<git-short-hash>.
// Injected as __APP_VERSION__ so the About page matches the native bundles.
function buildVersion() {
  // readFileSync rather than require(): this file is ESM (it uses import), and
  // `require` only worked because vite bundled the config as CJS.
  const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
  try {
    execSync('git describe --tags --exact-match', { stdio: 'ignore' });
    return pkg.version; // tagged build
  } catch {
    /* not on a tag */
  }
  try {
    const hash = execSync('git rev-parse --short HEAD').toString().trim();
    return hash ? `${pkg.version}-${hash}` : pkg.version;
  } catch {
    return pkg.version; // no git (e.g. CI source tarball)
  }
}

export default defineConfig({
  plugins: [react()],
  define: {
    __APP_VERSION__: JSON.stringify(buildVersion()),
  },
  base: './',
  root: fileURLToPath(new URL('./web', import.meta.url)),
  build: {
    outDir: fileURLToPath(new URL('./dist', import.meta.url)),
    emptyOutDir: true,
    target: 'esnext',
    minify: 'terser',
    terserOptions: {
      compress: { passes: 2, drop_console: false },
      mangle: true,
    },
    cssMinify: 'lightningcss',
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/react') || id.includes('node_modules/scheduler')) {
            return 'react';
          }
        },
      },
    },
  },
  server: {
    port: 5173,
    strictPort: true,
  },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./web', import.meta.url)),
      // Internal cross-layer imports use the paired name with core/ (web+core).
      '@web': fileURLToPath(new URL('./web', import.meta.url)),
      // Repo-root files reachable from web/: the logo and the licence texts the
      // About and onboarding screens render. Aliased because a relative
      // '../../assets/logo.svg' silently broke the moment a component moved one
      // level deeper during the restructure — twice, in different files.
      '@assets': fileURLToPath(new URL('./assets', import.meta.url)),
      '@root': fileURLToPath(new URL('.', import.meta.url)),
    },
  },
});
