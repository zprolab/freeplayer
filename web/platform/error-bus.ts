// Single error exit for the shell: stores/hooks report, <ErrorSurface> renders.
// A `console.error` is no longer the only trace of a failed load/delete/import.
import { toBridgeError, type BridgeError, type BridgeErrorOptions } from './errors';

export interface ErrorEntry {
  id: number;
  error: BridgeError;
  /** Where it happened ("load library", "delete playlist", …). */
  context: string;
}

export class ErrorBus {
  private entries: ErrorEntry[] = [];
  private nextId = 1;
  private readonly listeners = new Set<() => void>();

  get snapshot(): readonly ErrorEntry[] {
    return this.entries;
  }

  report(error: unknown, context: string, options: BridgeErrorOptions = {}): ErrorEntry {
    const entry: ErrorEntry = { id: this.nextId++, error: toBridgeError(error, options), context };
    this.entries = [...this.entries, entry];
    this.emit();
    return entry;
  }

  dismiss(id: number): void {
    const next = this.entries.filter((entry) => entry.id !== id);
    if (next.length === this.entries.length) return;
    this.entries = next;
    this.emit();
  }

  clear(): void {
    if (this.entries.length === 0) return;
    this.entries = [];
    this.emit();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

export const errorBus = new ErrorBus();

/** Report a caught failure at the boundary that knows what it was doing. */
export function reportError(error: unknown, context: string, options: BridgeErrorOptions = {}): void {
  errorBus.report(error, context, options);
}
