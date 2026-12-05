// ESLint flat config for the plain JavaScript in this repo: the behaviour
// suite (tests/) and the build/smoke tooling (scripts/, vite configs).
//
// The shipping app under web/ is TypeScript. It is linted by oxlint
// (.oxlintrc.json) because typescript-eslint 8 refuses to run against the
// project's TypeScript 7 compiler, and by `tsc --strict` (pnpm typecheck:web).
//
// `core/**` is excluded: it is the C++ core plus the browser-injected bridge
// shim (core/bridge/fp-shim.js), which runs in the page, not in the app bundle.
import js from '@eslint/js';
import globals from 'globals';
import react from 'eslint-plugin-react';
import reactHooks from 'eslint-plugin-react-hooks';

const REACT_RULES = {
  ...react.configs.flat.recommended.rules,
  ...reactHooks.configs.recommended.rules,
  // vite's automatic JSX runtime means React is not referenced directly.
  'react/react-in-jsx-scope': 'off',
  // A `console.error` in every bridge catch is deliberate, as are empty catches
  // around best-effort cleanup.
  'no-empty': ['error', { allowEmptyCatch: true }],
  // Known patterns kept as warnings, not silenced (see the react-hooks rules
  // enabled for tests): latest-value refs and setState inside effects.
  'react-hooks/refs': 'warn',
  'react-hooks/set-state-in-effect': 'warn',
};

export default [
  { ignores: ['dist/**', 'node_modules/**', 'build/**', 'core/**', 'docs/**', '.codereview/**'] },

  js.configs.recommended,

  {
    files: ['tests/**/*.{js,jsx}'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.browser, ...globals.node, vi: 'readonly' },
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    settings: { react: { version: 'detect' } },
    plugins: { react, 'react-hooks': reactHooks },
    rules: {
      ...REACT_RULES,
      // Tests drive hooks through a hand-rolled harness; calling them outside a
      // component render is how that harness works.
      'react-hooks/rules-of-hooks': 'off',
    },
  },

  {
    // Build tooling runs in Node (Buffer, process, ESM config files).
    files: ['scripts/**/*.mjs', 'vite.config.js', 'vitest.config.js', 'eslint.config.mjs'],
    languageOptions: { globals: { ...globals.node } },
  },
];
