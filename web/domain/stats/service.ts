// Stats/history queries. Thin typed wrapper; the SQL stays in the core.

import type { BridgeClient } from '@web/bridge';
import { parseStatsSummary } from '@web/contract/guards';
import type { StatsMetric, StatsSummary } from '@web/contract/models';

export class StatsService {
  private readonly client: BridgeClient;

  constructor(client: BridgeClient) {
    this.client = client;
  }

  async summary(metric: StatsMetric = 'plays'): Promise<StatsSummary> {
    return parseStatsSummary(await this.client.invoke('getStats', metric));
  }

  async query(params: Record<string, unknown>): Promise<unknown> {
    return this.client.invoke('queryStats', params);
  }

  async history(limit = 50): Promise<unknown[]> {
    const raw = await this.client.invoke('getPlayHistory', limit);
    return Array.isArray(raw) ? raw : [];
  }
}
