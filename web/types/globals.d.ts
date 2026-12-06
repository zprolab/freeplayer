// Runtime globals the page/worker scope defines or receives from the native
// host. Declaring them once means feature code never has to assert the shape
// of `window`/`globalThis` (the 2026-12 review's "assertion seam" finding).
export {};

declare global {

  /** WebKit's global prefix (iOS/macOS Safari and some native WebViews). */
  var webkitAudioContext: typeof AudioContext | undefined;

  /** Config line prepended by the plugin-sandbox host into the worker scope. */
  var __fpSandboxConfig: { entry: string; meta: { id?: unknown; name?: unknown; version?: unknown } } | undefined;
}
