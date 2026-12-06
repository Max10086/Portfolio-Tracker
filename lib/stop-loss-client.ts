import type { AssetStopLossConfig, StopTierId } from '@/components/position-optimization/types';
import type { StopAckMap } from '@/lib/stop-loss-config';
import {
  ackStorageKey,
  acknowledgeTier,
  clearAcksForAsset,
  parseAssetKey,
} from '@/lib/stop-loss-config';

export interface StopLossRemoteState {
  configs: Record<string, AssetStopLossConfig>;
  acks: StopAckMap;
  tableReady: boolean;
  /** Authoritative open keys from `current_holdings`; null if server could not load holdings. */
  openPositionKeys: string[] | null;
  openPositions: Array<{
    key: string;
    symbol: string;
    market_type: string;
    quantity: number;
  }> | null;
}

export interface FetchStopLossOptions {
  /** Bypass TTL and force a fresh network request. */
  force?: boolean;
  /** Matches `portfolioRefreshTrigger`; changing it invalidates stale cache entries. */
  portfolioVersion?: number;
}

const STOP_LOSS_CACHE_TTL_MS = 60 * 1000;

interface StopLossCacheEntry {
  data: StopLossRemoteState;
  fetchedAt: number;
  portfolioVersion: number;
  reconciled: boolean;
}

let remoteCache: StopLossCacheEntry | null = null;
let inflightFetch: { promise: Promise<StopLossRemoteState>; portfolioVersion: number } | null = null;

/** Returns the last fetched remote snapshot synchronously (even if stale) for instant tab hydration. */
export function getCachedStopLossRemote(): StopLossRemoteState | null {
  return remoteCache?.data ?? null;
}

export function isStopLossCacheFresh(portfolioVersion = 0): boolean {
  if (!remoteCache) return false;
  if (remoteCache.portfolioVersion !== portfolioVersion) return false;
  return Date.now() - remoteCache.fetchedAt < STOP_LOSS_CACHE_TTL_MS;
}

export function isStopLossCacheReconciled(data: StopLossRemoteState | null): boolean {
  return Boolean(data && remoteCache && remoteCache.data === data && remoteCache.reconciled);
}

export function markStopLossCacheReconciled(
  data: StopLossRemoteState,
  mergedConfigs: Record<string, AssetStopLossConfig>,
  mergedAcks: StopAckMap
): void {
  if (!remoteCache || remoteCache.data !== data) return;
  remoteCache = {
    ...remoteCache,
    data: {
      ...remoteCache.data,
      configs: { ...mergedConfigs },
      acks: { ...mergedAcks },
    },
    reconciled: true,
  };
}

/** Mark cache stale while keeping last snapshot for instant stale-while-revalidate display. */
export function invalidateStopLossRemoteCache(): void {
  if (remoteCache) {
    remoteCache = { ...remoteCache, fetchedAt: 0, reconciled: false };
  }
}

export function updateCachedStopLossConfig(
  assetKey: string,
  config: AssetStopLossConfig
): void {
  if (!remoteCache) return;
  remoteCache = {
    ...remoteCache,
    data: {
      ...remoteCache.data,
      configs: {
        ...remoteCache.data.configs,
        [assetKey]: config,
      },
    },
  };
}

export function removeCachedStopLossAsset(assetKey: string): void {
  if (!remoteCache) return;
  const nextConfigs = { ...remoteCache.data.configs };
  delete nextConfigs[assetKey];
  remoteCache = {
    ...remoteCache,
    data: {
      ...remoteCache.data,
      configs: nextConfigs,
      acks: clearAcksForAsset(remoteCache.data.acks, assetKey),
    },
  };
}

export function updateCachedStopLossAck(
  assetKey: string,
  tierId: StopTierId,
  stopPrice: number,
  sellPct: number
): void {
  if (!remoteCache) return;
  remoteCache = {
    ...remoteCache,
    data: {
      ...remoteCache.data,
      acks: acknowledgeTier(remoteCache.data.acks, assetKey, tierId, stopPrice, sellPct),
    },
  };
}

export function clearCachedStopLossAck(assetKey: string, tierId: StopTierId): void {
  if (!remoteCache) return;
  const storageKey = ackStorageKey(assetKey, tierId);
  if (!(storageKey in remoteCache.data.acks)) return;
  const nextAcks = { ...remoteCache.data.acks };
  delete nextAcks[storageKey];
  remoteCache = {
    ...remoteCache,
    data: {
      ...remoteCache.data,
      acks: nextAcks,
    },
  };
}

export async function fetchStopLossRemote(
  options: FetchStopLossOptions = {}
): Promise<StopLossRemoteState> {
  const force = options.force ?? false;
  const portfolioVersion = options.portfolioVersion ?? remoteCache?.portfolioVersion ?? 0;

  if (!force && isStopLossCacheFresh(portfolioVersion) && remoteCache) {
    return remoteCache.data;
  }

  if (!force && inflightFetch && inflightFetch.portfolioVersion === portfolioVersion) {
    return inflightFetch.promise;
  }

  const requestPromise = (async (): Promise<StopLossRemoteState> => {
    const response = await fetch('/api/stop-loss', { cache: 'no-store' });
    const payload = (await response.json().catch(() => ({}))) as StopLossRemoteState & {
      error?: string;
    };
    if (!response.ok) {
      throw new Error(payload.error || 'Failed to load stop-loss settings');
    }
    const result: StopLossRemoteState = {
      configs: payload.configs || {},
      acks: payload.acks || {},
      tableReady: payload.tableReady !== false,
      openPositionKeys: Array.isArray(payload.openPositionKeys)
        ? payload.openPositionKeys
        : payload.openPositionKeys === null
          ? null
          : [],
      openPositions: Array.isArray(payload.openPositions) ? payload.openPositions : null,
    };
    remoteCache = {
      data: result,
      fetchedAt: Date.now(),
      portfolioVersion,
      reconciled: false,
    };
    return result;
  })();

  const entry = { promise: requestPromise, portfolioVersion };
  inflightFetch = entry;
  requestPromise.finally(() => {
    if (inflightFetch === entry) {
      inflightFetch = null;
    }
  });

  return requestPromise;
}

/** Non-blocking background warm-up so switching to the Stops tab is instant. */
export function prefetchStopLossRemote(options: FetchStopLossOptions = {}): void {
  void fetchStopLossRemote(options).catch(() => {
    // Best-effort warm-up; StopLossView handles errors on active view.
  });
}

export async function saveStopLossRemote(
  assetKey: string,
  config: AssetStopLossConfig
): Promise<void> {
  const { symbol, market_type } = parseAssetKey(assetKey);
  const response = await fetch('/api/stop-loss', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ symbol, market_type, config }),
  });
  if (!response.ok) {
    invalidateStopLossRemoteCache();
    const payload = await response.json().catch(() => ({}));
    throw new Error(
      typeof payload.details === 'string' ? payload.details : payload.error || 'Save failed'
    );
  }
  updateCachedStopLossConfig(assetKey, config);
}

export async function ackStopLossRemote(
  assetKey: string,
  tierId: StopTierId,
  stopPrice: number,
  sellPct: number
): Promise<void> {
  const { symbol, market_type } = parseAssetKey(assetKey);
  const response = await fetch('/api/stop-loss/ack', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      symbol,
      market_type,
      tier_id: tierId,
      stop_price: stopPrice,
      sell_pct: sellPct,
    }),
  });
  if (!response.ok) {
    invalidateStopLossRemoteCache();
    const payload = await response.json().catch(() => ({}));
    throw new Error(payload.error || 'Ack failed');
  }
  updateCachedStopLossAck(assetKey, tierId, stopPrice, sellPct);
}

export async function deleteStopLossRemote(assetKey: string): Promise<void> {
  const { symbol, market_type } = parseAssetKey(assetKey);
  const response = await fetch('/api/stop-loss', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ symbol, market_type }),
  });
  if (!response.ok) {
    invalidateStopLossRemoteCache();
    const payload = await response.json().catch(() => ({}));
    throw new Error(
      typeof payload.details === 'string' ? payload.details : payload.error || 'Delete failed'
    );
  }
  removeCachedStopLossAsset(assetKey);
}

export async function clearStopLossAckRemote(
  assetKey: string,
  tierId: StopTierId
): Promise<void> {
  const { symbol, market_type } = parseAssetKey(assetKey);
  const response = await fetch('/api/stop-loss/ack', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ symbol, market_type, tier_id: tierId }),
  });
  if (!response.ok) {
    invalidateStopLossRemoteCache();
    const payload = await response.json().catch(() => ({}));
    throw new Error(payload.error || 'Clear ack failed');
  }
  clearCachedStopLossAck(assetKey, tierId);
}
