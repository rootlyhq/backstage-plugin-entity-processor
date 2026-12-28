import { createHash } from 'crypto';
import { Entity } from '@backstage/catalog-model';
import { CatalogProcessorCache } from '@backstage/plugin-catalog-node';
import { version } from '../../package.json';

const CACHE_KEY = 'rootly-sync';
const MAX_SPREAD = 0.2;

export type SyncTargetType =
  'service' | 'functionality' | 'team' | 'catalogEntity';

/** The record Rootly accepted. Empty means "try again next time". */
export type SyncResult = { targetId?: string };

export type SyncState = {
  fingerprint: string;
  nextSyncAt: number;
  targetId: string;
};

type FingerprintInput = {
  entity: Entity;
  type: SyncTargetType;
  proxyPath?: string;
  refreshIntervalMs: number;
};

/**
 * Hashes every input that decides what is sent to Rootly and where it is sent.
 * Anything new that the Rootly client starts reading from an entity must be added here.
 */
export function fingerprintOf({
  entity,
  type,
  proxyPath,
  refreshIntervalMs,
}: FingerprintInput): string {
  const annotations = Object.entries(entity.metadata.annotations ?? {})
    .filter(
      ([key]) =>
        key.startsWith('rootly.com/') || key === 'pagerduty.com/service-id',
    )
    .sort(([a], [b]) => (a < b ? -1 : 1));

  return createHash('sha256')
    .update(
      JSON.stringify([
        version,
        type,
        proxyPath ?? null,
        refreshIntervalMs,
        entity.kind,
        entity.metadata.namespace ?? null,
        entity.metadata.name,
        entity.metadata.description ?? null,
        entity.spec?.owner ?? null,
        annotations,
      ]),
    )
    .digest('hex');
}

/** Remembers the last sync of one entity in the cache Backstage keeps per entity and processor. */
export class SyncStateStore {
  constructor(
    private readonly cache: CatalogProcessorCache | undefined,
    private readonly refreshIntervalMs: number,
  ) {}

  /** Returns the last sync only while it still stands for this fingerprint. */
  async current(fingerprint: string): Promise<SyncState | undefined> {
    const state = await this.read();
    if (state?.fingerprint !== fingerprint) return undefined;

    const remaining = state.nextSyncAt - Date.now();
    return remaining > 0 && remaining <= this.refreshIntervalMs
      ? state
      : undefined;
  }

  async record(fingerprint: string, result: SyncResult): Promise<void> {
    if (result.targetId) {
      await this.cache?.set(CACHE_KEY, {
        fingerprint,
        targetId: result.targetId,
        nextSyncAt: this.nextSyncAt(),
      });
    } else {
      await this.forget();
    }
  }

  async forget(): Promise<void> {
    if (await this.read()) await this.cache?.set(CACHE_KEY, null);
  }

  /** Shortens the wait by up to 20% so entities do not all refresh together. */
  private nextSyncAt(): number {
    const wait = this.refreshIntervalMs * (1 - Math.random() * MAX_SPREAD);
    return Math.round(Date.now() + wait);
  }

  private async read(): Promise<SyncState | undefined> {
    return (await this.cache?.get<SyncState>(CACHE_KEY)) ?? undefined;
  }
}
