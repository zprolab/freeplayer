import { describe, expect, it } from 'vitest';

import { AudioGraph } from '@next/domain/playback/graph';
import { FakeAudioContext, createFakeAudioElement, createFakeGraph } from '@next/domain/playback/test-doubles';

describe('AudioGraph', () => {
  it('routes the element through EQ → analyser → gain → destination', () => {
    const harness = createFakeGraph();
    const { element } = createFakeAudioElement();
    const analyser = harness.graph.connect(element);
    const context = harness.context();

    expect(analyser).not.toBeNull();
    expect(context.sources).toHaveLength(1);
    expect(context.filters).toHaveLength(10);
    expect(context.analysers).toHaveLength(1);
    expect(context.gains).toHaveLength(1);
    // chain: source → filter0 ... filter9 → analyser → gain → destination
    expect(context.filters[0]?.connections).toContain(context.filters[1]);
    expect(context.filters[9]?.connections).toContain(context.analysers[0]);
    expect(context.analysers[0]?.connections).toContain(context.gains[0]);
    expect(context.gains[0]?.connections).toContain(context.destination);
    // element volume is neutralised so the graph is the only volume authority
    expect(element.volume).toBe(1);
    expect(harness.graph.state).toBe('running');
    expect(harness.graph.isConnectedTo(element)).toBe(true);
  });

  it('is idempotent for the live element', () => {
    const harness = createFakeGraph();
    const { element } = createFakeAudioElement();
    harness.graph.connect(element);
    harness.graph.connect(element);
    const context = harness.context();
    expect(context.sources).toHaveLength(1);
    expect(context.analysers).toHaveLength(1);
  });

  it('marks a previously captured element as burnt instead of re-routing it', () => {
    const harness = createFakeGraph();
    const first = createFakeAudioElement().element;
    const second = createFakeAudioElement().element;
    harness.graph.connect(first);
    harness.graph.connect(second);
    expect(harness.graph.isElementBurnt(first)).toBe(false);
    harness.graph.connect(first);
    expect(harness.graph.isElementBurnt(first)).toBe(true);
    expect(harness.graph.isConnectedTo(second)).toBe(true);
  });

  it('applies pending volume and gain on connect and ramps later changes', () => {
    const harness = createFakeGraph();
    const { element } = createFakeAudioElement();
    harness.graph.setVolume(0.5);
    harness.graph.setGainDb(6);
    harness.graph.connect(element);
    const gain = harness.context().gains[0];
    expect(gain?.gain.value).toBeCloseTo(0.5 * Math.pow(10, 6 / 20), 5);

    harness.graph.setVolume(0.25);
    expect(gain?.gain.targets.at(-1)?.target).toBeCloseTo(0.25 * Math.pow(10, 6 / 20), 5);
    harness.graph.setVolume(4);
    expect(gain?.gain.targets.at(-1)?.target).toBeCloseTo(1 * Math.pow(10, 6 / 20), 5);
    harness.graph.setVolume(Number.NaN);
    expect(gain?.gain.targets.at(-1)?.target).toBeCloseTo(1 * Math.pow(10, 6 / 20), 5);
  });

  it('applies EQ gains with clamping, before or after the graph exists', () => {
    const harness = createFakeGraph();
    const { element } = createFakeAudioElement();
    const gains = [100, -100, 3, 0, 0, 0, 0, 0, 0, 0];
    harness.graph.applyEq(gains, true);
    harness.graph.connect(element);
    const filters = harness.context().filters;
    expect(filters[0]?.gain.value).toBe(12);
    expect(filters[1]?.gain.value).toBe(-12);
    expect(filters[2]?.gain.value).toBe(3);

    harness.graph.applyEq([1, 1, 1, 1, 1, 1, 1, 1, 1, 1], false);
    expect(filters[5]?.gain.value).toBe(0);
  });

  it('disconnects every node, closes the context and reports closed', () => {
    const harness = createFakeGraph();
    const { element } = createFakeAudioElement();
    harness.graph.connect(element);
    const context = harness.context();
    harness.graph.dispose();
    expect(context.closed).toBe(true);
    expect(harness.graph.state).toBe('closed');
    expect(harness.graph.isConnectedTo(element)).toBe(false);
    expect(context.filters.every((filter) => filter.connections.length === 0)).toBe(true);
  });

  it('validates and stores the analyser FFT size', () => {
    const contexts: FakeAudioContext[] = [];
    const graph = new AudioGraph({
      createContext: () => {
        const context = new FakeAudioContext();
        contexts.push(context);
        return context;
      },
      fftSize: 4096,
      resumeRetries: 0,
    });
    expect(graph.getFftSize()).toBe(4096);
    const { element } = createFakeAudioElement();
    graph.connect(element);
    expect(graph.analyser?.fftSize).toBe(4096);
    expect(graph.setFftSize(12345)).toBe(8192);
    expect(graph.analyser?.fftSize).toBe(8192);
  });
});
