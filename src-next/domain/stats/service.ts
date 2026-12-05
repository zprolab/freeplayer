// Stats/history queries. Thin typed wrapper; the SQL stays in the core.

import type { BridgeClient } from '@next/bridge';
import type { StatsMetric, StatsSummary } from '@next/contract/models';

export class StatsService {
  private readonly client: BridgeClient;

  constructor(client: BridgeClient) {
    this.client = client;
  }

  async summary(metric: StatsMetric = 'plays'): Promise<StatsSummary> {
    const raw = await this.client.invoke('getStats', metric);
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new Error('getStats: expected an object');
    }
    const record = raw as Record<string, unknown>;
    const numberOrZero = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
    return {
      ...record,
      trackCount: numberOrZero(record['trackCount']),
      playlistCount: numberOrZero(record['playlistCount']),
      playCount: numberOrZero(record['playCount']),
    };
  }

  async query(params: Record<string, unknown>): Promise<unknown> {
    return this.client.invoke('queryStats', params);
  }

  async history(limit = 50): Promise<unknown[]> {
    const raw = await this.client.invoke('getPlayHistory', limit);
    return Array.isArray(raw) ? raw : [];
  }
}
