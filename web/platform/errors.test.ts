import { describe, expect, it } from 'vitest';
import { BridgeCallError, BridgeTimeoutError, BridgeUnavailableError } from '@/bridge/client';
import { BridgeContractError } from '@/contract/guards';
import { ErrorBus } from '@/platform/error-bus';
import { toBridgeError } from '@/platform/errors';

describe('toBridgeError', () => {
  it('classifies every bridge failure once', () => {
    expect(toBridgeError(new BridgeTimeoutError('getTracks', 20)).kind).toBe('timeout');
    expect(toBridgeError(new BridgeUnavailableError('getTracks')).kind).toBe('closed');
    expect(toBridgeError(new BridgeContractError('getTracks', 'bad shape')).kind).toBe('badShape');
    const native = toBridgeError(new BridgeCallError('getTracks', new Error('db locked')));
    expect(native.kind).toBe('native');
    expect(native.method).toBe('getTracks');
    expect(native.message).toContain('db locked');
  });
});

describe('ErrorBus', () => {
  it('reports, notifies subscribers and dismisses by id', () => {
    const bus = new ErrorBus();
    let notified = 0;
    bus.subscribe(() => { notified += 1; });
    const entry = bus.report(new Error('nope'), 'Load library', { method: 'getTracks' });
    expect(bus.snapshot).toHaveLength(1);
    expect(bus.snapshot[0]?.context).toBe('Load library');
    expect(notified).toBe(1);
    bus.dismiss(entry.id);
    expect(bus.snapshot).toHaveLength(0);
    expect(notified).toBe(2);
  });

  it('keeps entries in order until dismissed, then clears', () => {
    const bus = new ErrorBus();
    bus.report(new Error('a'), 'one');
    bus.report(new Error('b'), 'two');
    expect(bus.snapshot.map((entry) => entry.context)).toEqual(['one', 'two']);
    bus.clear();
    expect(bus.snapshot).toHaveLength(0);
  });
});
