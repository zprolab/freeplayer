// Vite's ambient module declarations: the behaviour suite imports app modules
// that use `?raw` asset imports and `import.meta.env`. tests/tsconfig.json sets
// `types: ["node"]` (the suite itself is plain Node + jsdom mocks), so the Vite
// client types are pulled in here instead of polluting the test sources.
/// <reference types="vite/client" />
