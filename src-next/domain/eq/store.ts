// Equalizer state: 10 gains + enabled. The same object feeds the audio graph and
// any UI, so a toggle/slider cannot disagree with what is audible.

import type { BridgeClient } from '@next/bridge';
import { parseEqState } from '@next/contract/guards';
import type { EqState } from '@next/contract/models';
import { EQ_BANDS, EQ_MAX, EQ_MIN } from '@next/domain/playback/eq';

export function defaultEqState(): EqState {
  return { enabled: false, gains: EQ_BANDS.map(() => 0), preset: 'Flat' };
}

export class EqStore {
  private readonly client: BridgeClient;
  private state: EqState = defaultEqState();
  private readonly listeners = new Set<() => void>();

  constructor(client: BridgeClient) {
    this.client = client;
  }

  get snapshot(): EqState {
    return { ...this.state, gains: [...this.state.gains] };
  }

  async load(): Promise<EqState> {
    const parsed = parseEqState(await this.client.invoke('getEqState'), 'getEqState');
    this.state = parsed ?? defaultEqState();
    this.emit();
    return this.snapshot;
  }

  async set(gains: readonly number[], enabled: boolean, preset: string | null = null): Promise<void> {
    if (gains.length !== EQ_BANDS.length) throw new Error(`EQ needs ${EQ_BANDS.length} gains, got ${gains.length}`);
    const clamped = gains.map((gain) => {
      const value = Number(gain);
      if (!Number.isFinite(value)) throw new Error('EQ gains must be finite numbers');
      return Math.min(Math.max(value, EQ_MIN), EQ_MAX);
    });
    await this.client.invoke('setEq', { gains: clamped, enabled, preset });
    this.state = { enabled, gains: clamped, preset };
    this.emit();
  }

  /** Native push channel (_pushEq) — apply without echoing back to native. */
  applyPush(value: unknown): void {
    const parsed = parseEqState(value, 'eq-change');
    if (parsed === null) return;
    this.state = parsed;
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
