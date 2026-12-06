// Every bridge/platform failure is classified once, so stores only ever see
// success values and the UI can decide retry/reload/report from `kind`.
import { BridgeCallError, BridgeTimeoutError, BridgeUnavailableError } from '@/bridge/client';
import { BridgeContractError } from '@/contract/guards';

export type BridgeError =
  | { kind: 'timeout'; method: string; message: string }
  | { kind: 'closed'; method: string; message: string }
  | { kind: 'denied'; method: string; message: string; reason?: string }
  | { kind: 'badShape'; method: string; message: string }
  | { kind: 'native'; method: string; message: string; cause: unknown };

export interface BridgeErrorOptions {
  method?: string;
  reason?: string;
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return String(error);
}

export function toBridgeError(error: unknown, options: BridgeErrorOptions = {}): BridgeError {
  const method = options.method ?? (error instanceof BridgeCallError ? error.method : 'unknown');
  if (error instanceof BridgeTimeoutError) {
    return { kind: 'timeout', method, message: error.message };
  }
  if (error instanceof BridgeUnavailableError) {
    return { kind: 'closed', method, message: error.message };
  }
  if (error instanceof BridgeContractError) {
    return { kind: 'badShape', method, message: error.message };
  }
  if (error instanceof BridgeCallError) {
    return { kind: 'native', method, message: error.message, cause: error.originalError };
  }
  return { kind: 'native', method, message: messageOf(error), cause: error };
}
