// The only module allowed to touch `window.freeplayer`. Everything else in the
// app goes through this typed client, so the bridge surface has one owner and
// one place to enforce timeouts/error normalisation.

import type { ArgsOf, BridgeMethod, ResultOf } from '@web/contract/methods';
import { subscribeEvents, type BridgeEventHandlers } from './events';
import type { BridgeGlobal } from './global';

export class BridgeUnavailableError extends Error {
  constructor(method: string) {
    super(`bridge unavailable: ${method} (not running inside a FreePlayer shell?)`);
    this.name = 'BridgeUnavailableError';
  }
}

export class BridgeTimeoutError extends Error {
  constructor(method: string, timeoutMs: number) {
    super(`bridge call timed out after ${timeoutMs}ms: ${method}`);
    this.name = 'BridgeTimeoutError';
  }
}

export class BridgeCallError extends Error {
  readonly method: string;
  readonly originalError: unknown;

  constructor(method: string, cause: unknown) {
    super(`bridge call failed: ${method}: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'BridgeCallError';
    this.method = method;
    this.originalError = cause;
  }
}

export interface BridgeClientOptions {
  /** Default 20s: import/scan calls are async and run on the core worker pool. */
  timeoutMs?: number;
  /** Injectable for tests; defaults to `window.freeplayer`. */
  api?: BridgeGlobal | undefined;
}

function currentBridge(): BridgeGlobal | undefined {
  return typeof window === 'undefined' ? undefined : window.freeplayer;
}

export class BridgeClient {
  readonly timeoutMs: number;
  /** Explicit injection wins; otherwise the window slot is re-read per call so a
   *  shim injected (or replaced) after construction is picked up. */
  private readonly injected: BridgeGlobal | undefined;

  constructor(options: BridgeClientOptions = {}) {
    this.injected = options.api;
    this.timeoutMs = options.timeoutMs ?? 20_000;
  }

  private resolveApi(): BridgeGlobal | undefined {
    return this.injected ?? currentBridge();
  }

  get available(): boolean {
    return this.resolveApi() !== undefined;
  }

  /**
   * Untyped invoke for the compatibility seam. Unlike `invoke`, the method name
   * is not checked against the generated contract, so it is only used by
   * the platform ports; new code must use `invoke`.
   */
  invokeRaw(method: string, ...args: readonly unknown[]): Promise<unknown> {
    return this.invokeRawWithTimeout(method, args, this.timeoutMs);
  }

  /** Raw invoke with a per-call timeout (import batches use a tighter budget). */
  invokeRawWithTimeout(method: string, args: readonly unknown[], timeoutMs: number): Promise<unknown> {
    const api = this.resolveApi();
    if (api === undefined) return Promise.reject(new BridgeUnavailableError(method));
    const fn = api[method];
    if (typeof fn !== 'function') return Promise.reject(new BridgeUnavailableError(method));
    let call: Promise<unknown>;
    try {
      call = (fn as (...callArgs: unknown[]) => Promise<unknown>).apply(api, [...args]);
    } catch (error) {
      return Promise.reject(new BridgeCallError(method, error));
    }
    return this.withTimeout(method, call, timeoutMs);
  }

  invoke<M extends BridgeMethod>(method: M, ...args: ArgsOf<M>): Promise<ResultOf<M>> {
    const api = this.resolveApi();
    if (api === undefined) return Promise.reject(new BridgeUnavailableError(method));
    const fn = api[method];
    if (typeof fn !== 'function') return Promise.reject(new BridgeUnavailableError(method));

    let call: Promise<unknown>;
    try {
      call = (fn as (...callArgs: unknown[]) => Promise<unknown>).apply(api, [...args]);
    } catch (error) {
      return Promise.reject(new BridgeCallError(method, error));
    }

    return this.withTimeout(method, call) as Promise<ResultOf<M>>;
  }

  /** Subscribe to native push channels (media keys / tray control / EQ). */
  subscribe(handlers: BridgeEventHandlers): () => void {
    return subscribeEvents(this.resolveApi(), handlers);
  }

  private withTimeout(method: string, call: Promise<unknown>, timeoutMs = this.timeoutMs): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => reject(new BridgeTimeoutError(method, timeoutMs)), timeoutMs);
      call.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(error instanceof Error ? error : new BridgeCallError(method, error));
        },
      );
    });
  }
}
