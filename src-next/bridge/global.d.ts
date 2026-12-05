import type { EqState } from '@next/contract/models';

/** The object the injected shim installs on `window.freeplayer`. */
export type BridgeGlobal = {
  _invoke: (method: string, ...args: unknown[]) => Promise<unknown>;
  _resolve?: (id: number, result: unknown) => void;
  _reject?: (id: number, reason: string) => void;
  onMediaKey?: (callback: ((action: string) => void) | null | undefined) => void;
  onPlaybackControl?: (callback: ((event: { action?: string }) => void) | null | undefined) => void;
  onEqChange?: (callback: ((state: EqState | null) => void) | null | undefined) => void;
  [rpc: string]: unknown;
};

declare global {
  interface Window {
    freeplayer?: BridgeGlobal;
    __FP_SHELL?: { mediaBase?: string };
  }
}
