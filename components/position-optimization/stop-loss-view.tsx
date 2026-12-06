'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Button } from '@/components/ui/button';
import { Bell, CheckCircle2, ShieldCheck, SlidersHorizontal, Trash2 } from 'lucide-react';
import { formatFullMoney } from './chart-theme';
import { StopLossLadder } from './stop-loss-ladder';
import {
  STOP_TIER_META,
  type AssetRow,
  type AssetStopLossConfig,
  type StopTierId,
  assetRowKey,
} from './types';
import { quoteCurrencyForMarket } from '@/lib/market-currency';
import {
  mergeHeldAssetsForStops,
  type LiveHoldingSnapshot,
} from '@/lib/stops-held-assets';
import {
  ackStorageKey,
  acknowledgeTier,
  clearAckIfRecovered,
  emptyStopConfig,
  isTierAcknowledged,
  loadStopAcknowledgements,
  clearAcksForAsset,
  isAssetKeyEligibleForStopLoss,
  loadStopLossConfigs,
  mergeAckMaps,
  parseAckStorageKey,
  parseAssetKey,
  removeStopLossConfigForAsset,
  saveStopAcknowledgements,
  saveStopLossConfigs,
  type StopAckMap,
} from '@/lib/stop-loss-config';
import {
  ackStopLossRemote,
  clearCachedStopLossAck,
  clearStopLossAckRemote,
  deleteStopLossRemote,
  fetchStopLossRemote,
  getCachedStopLossRemote,
  isStopLossCacheReconciled,
  markStopLossCacheReconciled,
  removeCachedStopLossAsset,
  saveStopLossRemote,
  updateCachedStopLossAck,
  updateCachedStopLossConfig,
  type StopLossRemoteState,
} from '@/lib/stop-loss-client';

interface StopLossViewProps {
  assets: AssetRow[];
  assetNameByKey?: Record<string, string>;
  /** Portfolio base currency (currency of `asset.currentValue`, e.g. USD). */
  baseCurrency?: string;
  /** Bumps when portfolio transactions change — refetch holdings + stop sync. */
  portfolioRefreshTrigger?: number;
  /** Same holdings feed as the portfolio card (updates immediately after trades). */
  liveHoldings?: LiveHoldingSnapshot[];
}

type TierField = 'price' | 'sellPct';

interface TierDraft {
  price: string;
  sellPct: string;
}

type AssetDraft = Record<StopTierId, TierDraft>;

function emptyDraft(): AssetDraft {
  return {
    relief: { price: '', sellPct: '' },
    retreat: { price: '', sellPct: '' },
    bailout: { price: '', sellPct: '' },
  };
}

function configToDraft(config: AssetStopLossConfig): AssetDraft {
  const toStr = (n: number | null) => (n != null && Number.isFinite(n) ? String(n) : '');
  return {
    relief: { price: toStr(config.relief.price), sellPct: toStr(config.relief.sellPct) },
    retreat: { price: toStr(config.retreat.price), sellPct: toStr(config.retreat.sellPct) },
    bailout: { price: toStr(config.bailout.price), sellPct: toStr(config.bailout.sellPct) },
  };
}

function buildDraftsForAssets(
  held: AssetRow[],
  configs: Record<string, AssetStopLossConfig>
): Record<string, AssetDraft> {
  const out: Record<string, AssetDraft> = {};
  for (const asset of held) {
    const key = assetRowKey(asset.symbol, asset.marketType);
    out[key] = configToDraft(configs[key] || emptyStopConfig());
  }
  return out;
}

function parseOptionalPositive(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n;
}

function parseSellPct(raw: string): number | null {
  const n = parseOptionalPositive(raw);
  if (n == null) return null;
  if (n > 100) return 100;
  return n;
}

function draftToConfig(draft: AssetDraft): AssetStopLossConfig {
  const tier = (id: StopTierId) => ({
    price: parseOptionalPositive(draft[id].price),
    sellPct: parseSellPct(draft[id].sellPct),
  });
  return {
    relief: tier('relief'),
    retreat: tier('retreat'),
    bailout: tier('bailout'),
  };
}

function formatQty(qty: number, marketType: string): string {
  if (marketType === 'CRYPTO') {
    return qty.toLocaleString('en-US', { maximumFractionDigits: 8 });
  }
  return qty.toLocaleString('en-US', { maximumFractionDigits: 4 });
}

function formatUnitPrice(price: number, marketType: string, currency: string): string {
  if (marketType === 'CRYPTO' && price < 1) {
    return `${currency} ${price.toLocaleString('en-US', { maximumFractionDigits: 6 })}`;
  }
  return formatFullMoney(price, currency);
}

interface StopPositionValueDisplay {
  amount: number;
  currency: string;
  baseEquivalent: number | null;
}

/**
 * `asset.currentValue` is denominated in portfolio `baseCurrency` (e.g. USD),
 * while `price` is in the asset's native quote currency (`priceCurrency`, e.g. CNY/HKD).
 * Compute native position value (`price * qty`) when quote currency differs from base currency
 * so Value matches the Price currency instead of mislabeling the USD value as CNY/HKD.
 */
function resolveStopPositionValueDisplay(params: {
  price: number;
  qty: number;
  priceCurrency: string;
  baseValue: number;
  baseCurrency: string;
}): StopPositionValueDisplay {
  const { price, qty, priceCurrency, baseValue, baseCurrency } = params;
  const safeBaseValue = Number.isFinite(baseValue) ? baseValue : 0;

  if (priceCurrency === baseCurrency) {
    return {
      amount: safeBaseValue,
      currency: baseCurrency,
      baseEquivalent: null,
    };
  }

  if (Number.isFinite(price) && price > 0 && Number.isFinite(qty) && qty > 0) {
    return {
      amount: price * qty,
      currency: priceCurrency,
      baseEquivalent: safeBaseValue > 0 ? safeBaseValue : null,
    };
  }

  return {
    amount: safeBaseValue,
    currency: baseCurrency,
    baseEquivalent: null,
  };
}

const TIER_ORDER: StopTierId[] = ['relief', 'retreat', 'bailout'];

function configHasData(config: AssetStopLossConfig): boolean {
  return TIER_ORDER.some(
    (id) => config[id].price != null || config[id].sellPct != null
  );
}

const TIER_UI: Record<
  StopTierId,
  { accent: string; border: string; chip: string }
> = {
  relief: {
    accent: 'text-amber-700 dark:text-amber-300',
    border: 'border-amber-500/40',
    chip: 'bg-amber-500/15 text-amber-900 dark:text-amber-100',
  },
  retreat: {
    accent: 'text-orange-700 dark:text-orange-300',
    border: 'border-orange-500/40',
    chip: 'bg-orange-500/15 text-orange-900 dark:text-orange-100',
  },
  bailout: {
    accent: 'text-red-700 dark:text-red-300',
    border: 'border-red-500/40',
    chip: 'bg-red-500/15 text-red-900 dark:text-red-100',
  },
};

function riskDotSeverity(row: EvaluatedRow): number {
  if (row.activeAlerts.length > 0) {
    return row.worstActive?.meta.severity ?? 3;
  }
  if (row.tiers.some((t) => t.configured)) return 0;
  return -1;
}

interface EvaluatedTier {
  tierId: StopTierId;
  meta: (typeof STOP_TIER_META)[StopTierId];
  configured: boolean;
  triggered: boolean;
  acknowledged: boolean;
  activeAlert: boolean;
  stopPrice: number | null;
  sellPct: number | null;
  sellQty: number;
}

interface EvaluatedRow {
  asset: AssetRow;
  key: string;
  currency: string;
  price: number;
  qty: number;
  valueDisplay: StopPositionValueDisplay;
  tiers: EvaluatedTier[];
  activeAlerts: EvaluatedTier[];
  worstActive: EvaluatedTier | null;
  ladderMin: number;
  ladderMax: number;
}

function MiniRiskBar({
  price,
  minP,
  maxP,
  tiers,
  severity,
}: {
  price: number;
  minP: number;
  maxP: number;
  tiers: EvaluatedTier[];
  severity: number;
}) {
  const span = maxP - minP || 1;
  const pct = Math.min(100, Math.max(0, ((price - minP) / span) * 100));
  const stopPcts = tiers
    .filter((t) => t.stopPrice != null)
    .map((t) => ({
      tierId: t.tierId,
      pct: Math.min(100, Math.max(0, ((t.stopPrice! - minP) / span) * 100)),
    }));

  const barTone =
    severity >= 3
      ? 'from-red-500/80 to-red-900/40'
      : severity === 2
        ? 'from-orange-500/70 to-orange-900/30'
        : severity === 1
          ? 'from-amber-400/70 to-amber-900/30'
          : 'from-emerald-500/50 to-muted';

  return (
    <div className="relative h-14 w-8 shrink-0 overflow-hidden rounded-md border bg-muted/30">
      <div className={`absolute inset-0 bg-gradient-to-t ${barTone}`} />
      {stopPcts.map((s) => (
        <div
          key={s.tierId}
          className="absolute left-0 right-0 border-t border-white/70 dark:border-white/30"
          style={{ bottom: `${s.pct}%` }}
        />
      ))}
      <div
        className="absolute left-0.5 right-0.5 h-1 rounded-full bg-foreground shadow"
        style={{ bottom: `calc(${pct}% - 2px)` }}
      />
    </div>
  );
}

export function StopLossView({
  assets,
  assetNameByKey = {},
  baseCurrency = 'USD',
  portfolioRefreshTrigger = 0,
  liveHoldings,
}: StopLossViewProps) {
  const normalizedBaseCurrency = (baseCurrency || 'USD').trim().toUpperCase();
  const initialRemoteRef = useRef<StopLossRemoteState | null | undefined>(undefined);
  if (initialRemoteRef.current === undefined) {
    initialRemoteRef.current = getCachedStopLossRemote();
  }
  const initialRemote = initialRemoteRef.current;

  const [openPositionKeySet, setOpenPositionKeySet] = useState<Set<string> | null>(() =>
    initialRemote
      ? initialRemote.openPositionKeys === null
        ? null
        : new Set(initialRemote.openPositionKeys)
      : null
  );
  const [serverOpenPositions, setServerOpenPositions] = useState<LiveHoldingSnapshot[] | null>(
    () =>
      initialRemote?.openPositions?.map((p) => ({
        key: p.key,
        symbol: p.symbol,
        market_type: p.market_type,
        quantity: p.quantity,
      })) ?? null
  );

  const heldAssets = useMemo(
    () =>
      mergeHeldAssetsForStops(
        assets,
        liveHoldings,
        openPositionKeySet,
        serverOpenPositions
      ),
    [assets, liveHoldings, openPositionKeySet, serverOpenPositions]
  );

  const [drafts, setDrafts] = useState<Record<string, AssetDraft>>(() => {
    const local = loadStopLossConfigs();
    const merged = initialRemote ? { ...local, ...initialRemote.configs } : local;
    return buildDraftsForAssets(heldAssets, merged);
  });
  const [acks, setAcks] = useState<StopAckMap>(() => {
    const localAcks = loadStopAcknowledgements();
    return initialRemote ? mergeAckMaps(localAcks, initialRemote.acks) : localAcks;
  });
  const [remoteLoaded, setRemoteLoaded] = useState(() => Boolean(initialRemote));
  const [tableReady, setTableReady] = useState(() => initialRemote?.tableReady ?? true);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [expandedEdit, setExpandedEdit] = useState<Record<string, boolean>>({});
  const [configVersion, setConfigVersion] = useState(0);
  const saveTimersRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const dirtyKeysRef = useRef<Set<string>>(new Set());
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const heldKeysSignature = useMemo(
    () =>
      heldAssets
        .map((a) => assetRowKey(a.symbol, a.marketType))
        .sort()
        .join('|'),
    [heldAssets]
  );

  const syncStopLossRemote = useCallback(async (portfolioVersion: number) => {
    try {
      const remote = await fetchStopLossRemote({ portfolioVersion });
      if (!isMountedRef.current) return;

      if (remote === initialRemoteRef.current && isStopLossCacheReconciled(remote)) {
        return;
      }
      initialRemoteRef.current = remote;

      setOpenPositionKeySet(
        remote.openPositionKeys === null ? null : new Set(remote.openPositionKeys)
      );
      setServerOpenPositions(
        remote.openPositions?.map((p) => ({
          key: p.key,
          symbol: p.symbol,
          market_type: p.market_type,
          quantity: p.quantity,
        })) ?? null
      );
      setTableReady(remote.tableReady);
      const local = loadStopLossConfigs();
      const mergedConfigs = { ...remote.configs };

      if (remote.tableReady) {
        for (const [key, config] of Object.entries(local)) {
          if (!isAssetKeyEligibleForStopLoss(key)) continue;
          if (!mergedConfigs[key] && configHasData(config)) {
            try {
              await saveStopLossRemote(key, config);
              mergedConfigs[key] = config;
            } catch {
              mergedConfigs[key] = config;
            }
          }
        }
      } else {
        for (const [key, config] of Object.entries(local)) {
          if (isAssetKeyEligibleForStopLoss(key)) {
            mergedConfigs[key] = config;
          }
        }
      }

      const ineligibleKeys = Object.keys(mergedConfigs).filter(
        (key) => configHasData(mergedConfigs[key]) && !isAssetKeyEligibleForStopLoss(key)
      );
      for (const key of ineligibleKeys) {
        delete mergedConfigs[key];
        if (remote.tableReady) {
          try {
            await deleteStopLossRemote(key);
          } catch {
            // Best-effort cleanup for cash-like assets (e.g. USDT).
          }
        }
      }

      saveStopLossConfigs(mergedConfigs);

      const localAcks = loadStopAcknowledgements();
      let mergedAcks = mergeAckMaps(localAcks, remote.acks);
      for (const key of ineligibleKeys) {
        mergedAcks = clearAcksForAsset(mergedAcks, key);
      }

      if (remote.tableReady) {
        for (const [storageKey, entry] of Object.entries(localAcks)) {
          if (remote.acks[storageKey]) continue;
          const parsed = parseAckStorageKey(storageKey);
          if (!parsed) continue;
          try {
            await ackStopLossRemote(
              parsed.assetKey,
              parsed.tierId,
              entry.stopPrice,
              entry.sellPct
            );
            mergedAcks = {
              ...mergedAcks,
              [storageKey]: entry,
            };
          } catch {
            // Keep local ack until next successful sync.
          }
        }
      }

      saveStopAcknowledgements(mergedAcks);
      markStopLossCacheReconciled(remote, mergedConfigs, mergedAcks);
      if (!isMountedRef.current) return;

      setDrafts((prev) => {
        const next = { ...prev };
        let changed = false;
        for (const [key, config] of Object.entries(mergedConfigs)) {
          if (dirtyKeysRef.current.has(key)) continue;
          const nextDraft = configToDraft(config);
          const cur = prev[key];
          if (
            !cur ||
            cur.relief.price !== nextDraft.relief.price ||
            cur.relief.sellPct !== nextDraft.relief.sellPct ||
            cur.retreat.price !== nextDraft.retreat.price ||
            cur.retreat.sellPct !== nextDraft.retreat.sellPct ||
            cur.bailout.price !== nextDraft.bailout.price ||
            cur.bailout.sellPct !== nextDraft.bailout.sellPct
          ) {
            next[key] = nextDraft;
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      setAcks(mergedAcks);
      setConfigVersion((v) => v + 1);
      setSyncError(null);
    } catch (err) {
      if (!isMountedRef.current) return;
      const fallbackAcks = loadStopAcknowledgements();
      setAcks(fallbackAcks);
      setSyncError(err instanceof Error ? err.message : 'Failed to load stop settings');
    } finally {
      if (isMountedRef.current) {
        setRemoteLoaded(true);
      }
    }
  }, []);

  useEffect(() => {
    void syncStopLossRemote(portfolioRefreshTrigger);
  }, [syncStopLossRemote, portfolioRefreshTrigger]);

  const heldKeySet = useMemo(
    () => new Set(heldAssets.map((a) => assetRowKey(a.symbol, a.marketType))),
    [heldAssets]
  );

  useEffect(() => {
    const stored = loadStopLossConfigs();
    setDrafts((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const key of Object.keys(next)) {
        if (!heldKeySet.has(key)) {
          delete next[key];
          changed = true;
        }
      }
      for (const asset of heldAssets) {
        const key = assetRowKey(asset.symbol, asset.marketType);
        if (!(key in next)) {
          next[key] = configToDraft(stored[key] || emptyStopConfig());
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [heldKeysSignature, heldAssets, heldKeySet]);

  const persistDraft = useCallback((assetKey: string, draft: AssetDraft) => {
    const config = draftToConfig(draft);
    dirtyKeysRef.current.add(assetKey);
    const stored = loadStopLossConfigs();
    stored[assetKey] = config;
    saveStopLossConfigs(stored);
    updateCachedStopLossConfig(assetKey, config);

    if (!tableReady) return;

    const existing = saveTimersRef.current[assetKey];
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      void saveStopLossRemote(assetKey, config)
        .then(() => {
          if (saveTimersRef.current[assetKey] === timer) {
            dirtyKeysRef.current.delete(assetKey);
            delete saveTimersRef.current[assetKey];
          }
          if (!isMountedRef.current) return;
          setSyncError(null);
          setConfigVersion((v) => v + 1);
        })
        .catch((err) => {
          if (!isMountedRef.current) return;
          setSyncError(err instanceof Error ? err.message : 'Failed to save stop settings');
        });
    }, 450);
    saveTimersRef.current[assetKey] = timer;
    setConfigVersion((v) => v + 1);
  }, [tableReady]);

  const orphanStopKeys = useMemo(() => {
    if (!remoteLoaded) return [];
    const stored = loadStopLossConfigs();
    return Object.keys(stored)
      .filter(
        (key) =>
          isAssetKeyEligibleForStopLoss(key) &&
          !heldKeySet.has(key) &&
          configHasData(stored[key])
      )
      .sort();
  }, [heldKeySet, remoteLoaded, configVersion]);

  const deleteAssetStops = useCallback(
    async (assetKey: string) => {
      const pending = saveTimersRef.current[assetKey];
      if (pending) clearTimeout(pending);
      delete saveTimersRef.current[assetKey];
      dirtyKeysRef.current.add(assetKey);

      const stored = loadStopLossConfigs();
      saveStopLossConfigs(removeStopLossConfigForAsset(stored, assetKey));
      removeCachedStopLossAsset(assetKey);

      setDrafts((prev) => {
        if (!(assetKey in prev)) return prev;
        const next = { ...prev };
        delete next[assetKey];
        return next;
      });
      setAcks((prev) => {
        const next = clearAcksForAsset(prev, assetKey);
        saveStopAcknowledgements(next);
        return next;
      });
      setExpandedEdit((prev) => {
        if (!(assetKey in prev)) return prev;
        const next = { ...prev };
        delete next[assetKey];
        return next;
      });
      setConfigVersion((v) => v + 1);

      if (!tableReady) return;
      try {
        await deleteStopLossRemote(assetKey);
        dirtyKeysRef.current.delete(assetKey);
        if (isMountedRef.current) setSyncError(null);
      } catch (err) {
        if (isMountedRef.current) {
          setSyncError(err instanceof Error ? err.message : 'Failed to delete stop settings');
        }
      }
    },
    [tableReady]
  );

  const updateField = (
    assetKey: string,
    tier: StopTierId,
    field: TierField,
    value: string
  ) => {
    setDrafts((prev) => {
      const current = prev[assetKey] || emptyDraft();
      const nextDraft = {
        ...current,
        [tier]: { ...current[tier], [field]: value },
      };
      persistDraft(assetKey, nextDraft);
      return { ...prev, [assetKey]: nextDraft };
    });
  };

  const evaluated: EvaluatedRow[] = useMemo(() => {
    return heldAssets.map((asset) => {
      const key = assetRowKey(asset.symbol, asset.marketType);
      const draft = drafts[key] || emptyDraft();
      const config = draftToConfig(draft);
      const price = asset.currentPrice ?? 0;
      const qty = asset.quantity ?? 0;
      const currency = (
        asset.priceCurrency || quoteCurrencyForMarket(asset.marketType)
      )
        .trim()
        .toUpperCase();
      const valueDisplay = resolveStopPositionValueDisplay({
        price,
        qty,
        priceCurrency: currency,
        baseValue: asset.currentValue,
        baseCurrency: normalizedBaseCurrency,
      });

      const tiers: EvaluatedTier[] = TIER_ORDER.map((tierId) => {
        const meta = STOP_TIER_META[tierId];
        const tierConfig = config[tierId];
        const configured = tierConfig.price != null && tierConfig.sellPct != null;
        const triggered =
          configured && price > 0 && tierConfig.price != null && price < tierConfig.price;
        const acknowledged = isTierAcknowledged(
          acks,
          key,
          tierId,
          tierConfig.price,
          tierConfig.sellPct
        );
        const activeAlert = triggered && !acknowledged;
        const sellQty =
          triggered && tierConfig.sellPct != null ? (qty * tierConfig.sellPct) / 100 : 0;
        return {
          tierId,
          meta,
          configured,
          triggered,
          acknowledged,
          activeAlert,
          stopPrice: tierConfig.price,
          sellPct: tierConfig.sellPct,
          sellQty,
        };
      });

      const activeAlerts = tiers.filter((t) => t.activeAlert);
      const worstActive =
        activeAlerts.length > 0
          ? activeAlerts.reduce((a, b) => (a.meta.severity >= b.meta.severity ? a : b))
          : null;

      const ladderPrices = [
        price,
        ...tiers.map((t) => t.stopPrice).filter((p): p is number => p != null && p > 0),
      ];
      const rawMin = Math.min(...ladderPrices);
      const rawMax = Math.max(...ladderPrices);
      const pad = (rawMax - rawMin) * 0.12 || rawMax * 0.05 || 1;

      return {
        asset,
        key,
        currency,
        price,
        qty,
        valueDisplay,
        tiers,
        activeAlerts,
        worstActive,
        ladderMin: Math.max(0, rawMin - pad),
        ladderMax: rawMax + pad,
      };
    });
  }, [heldAssets, drafts, acks, normalizedBaseCurrency]);

  useEffect(() => {
    if (!remoteLoaded) return;
    setAcks((prev) => {
      let next = prev;
      const clearedTiers: Array<{ assetKey: string; tierId: StopTierId }> = [];
      for (const row of evaluated) {
        for (const t of row.tiers) {
          const beforeKey = ackStorageKey(row.key, t.tierId);
          const hadAck = Boolean(next[beforeKey]);
          next = clearAckIfRecovered(next, row.key, t.tierId, row.price, t.stopPrice);
          if (hadAck && !next[beforeKey]) {
            clearedTiers.push({ assetKey: row.key, tierId: t.tierId });
          }
        }
      }
      if (clearedTiers.length === 0) return prev;
      saveStopAcknowledgements(next);
      for (const item of clearedTiers) {
        clearCachedStopLossAck(item.assetKey, item.tierId);
      }
      if (tableReady) {
        for (const item of clearedTiers) {
          void clearStopLossAckRemote(item.assetKey, item.tierId).catch(() => {});
        }
      }
      return next;
    });
  }, [evaluated, remoteLoaded, tableReady]);

  const persistAck = async (
    assetKey: string,
    tierId: StopTierId,
    stopPrice: number,
    sellPct: number
  ) => {
    setAcks((prev) => {
      const next = acknowledgeTier(prev, assetKey, tierId, stopPrice, sellPct);
      saveStopAcknowledgements(next);
      return next;
    });
    updateCachedStopLossAck(assetKey, tierId, stopPrice, sellPct);
    if (!tableReady) return;
    try {
      await ackStopLossRemote(assetKey, tierId, stopPrice, sellPct);
      if (isMountedRef.current) setSyncError(null);
    } catch (err) {
      if (isMountedRef.current) {
        setSyncError(err instanceof Error ? err.message : 'Failed to save acknowledgement');
      }
    }
  };

  const acknowledgeOne = (
    assetKey: string,
    tierId: StopTierId,
    stopPrice: number,
    sellPct: number
  ) => {
    void persistAck(assetKey, tierId, stopPrice, sellPct);
  };

  const acknowledgeAllActive = () => {
    const pending: Array<{
      assetKey: string;
      tierId: StopTierId;
      stopPrice: number;
      sellPct: number;
    }> = [];
    for (const row of evaluated) {
      for (const t of row.activeAlerts) {
        if (t.stopPrice != null && t.sellPct != null) {
          pending.push({
            assetKey: row.key,
            tierId: t.tierId,
            stopPrice: t.stopPrice,
            sellPct: t.sellPct,
          });
        }
      }
    }
    if (pending.length === 0) return;

    setAcks((prev) => {
      let next = prev;
      for (const item of pending) {
        next = acknowledgeTier(next, item.assetKey, item.tierId, item.stopPrice, item.sellPct);
      }
      saveStopAcknowledgements(next);
      return next;
    });
    for (const item of pending) {
      updateCachedStopLossAck(item.assetKey, item.tierId, item.stopPrice, item.sellPct);
    }

    if (!tableReady) return;
    void (async () => {
      try {
        await Promise.all(
          pending.map((item) =>
            ackStopLossRemote(item.assetKey, item.tierId, item.stopPrice, item.sellPct)
          )
        );
        if (isMountedRef.current) setSyncError(null);
      } catch (err) {
        if (isMountedRef.current) {
          setSyncError(err instanceof Error ? err.message : 'Failed to save acknowledgement');
        }
      }
    })();
  };

  const activeAlertCount = evaluated.reduce((n, row) => n + row.activeAlerts.length, 0);
  const armedCount = evaluated.filter((row) => row.tiers.some((t) => t.configured)).length;
  const anyConfigured = armedCount > 0;

  const sorted = useMemo(() => {
    return [...evaluated].sort((a, b) => {
      const sevA = a.worstActive?.meta.severity ?? 0;
      const sevB = b.worstActive?.meta.severity ?? 0;
      if (sevB !== sevA) return sevB - sevA;
      return b.asset.currentValue - a.asset.currentValue;
    });
  }, [evaluated]);

  if (heldAssets.length === 0 && orphanStopKeys.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No open non-cash positions. Add holdings to configure stop-loss tiers.
      </p>
    );
  }

  const orphanSection =
    orphanStopKeys.length > 0 ? (
      <section className="space-y-3 rounded-2xl border border-dashed bg-muted/20 p-4">
        <div>
          <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Closed positions
          </p>
          <p className="mt-1 text-sm text-muted-foreground">
            Stop settings for assets you no longer hold. Remove them so they do not reappear if you
            buy again later.
          </p>
        </div>
        <ul className="space-y-2">
          {orphanStopKeys.map((key) => {
            let symbol = key;
            let market = '';
            try {
              const parsed = parseAssetKey(key);
              symbol = parsed.symbol;
              market = parsed.market_type;
            } catch {
              // keep raw key as label fallback
            }
            const displayName = assetNameByKey[key] || symbol;
            return (
              <li
                key={`orphan-${key}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-card px-3 py-2"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">{displayName}</p>
                  <p className="text-xs text-muted-foreground">
                    {market ? `${symbol} · ${market}` : key}
                  </p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="shrink-0 text-destructive hover:bg-destructive/10 hover:text-destructive"
                  onClick={() => void deleteAssetStops(key)}
                >
                  <Trash2 className="mr-1.5 h-4 w-4" aria-hidden />
                  Remove stops
                </Button>
              </li>
            );
          })}
        </ul>
      </section>
    ) : null;

  if (heldAssets.length === 0) {
    return (
      <div className="space-y-6">
        {!remoteLoaded && (
          <p className="text-sm text-muted-foreground">Loading stop-loss settings…</p>
        )}
        {syncError && (
          <p className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-900 dark:text-red-100">
            {syncError}
          </p>
        )}
        {orphanSection}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {!remoteLoaded && (
        <p className="text-sm text-muted-foreground">Loading stop-loss settings…</p>
      )}
      {!tableReady && remoteLoaded && (
        <p className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-950 dark:text-amber-100">
          Cloud save unavailable: run Supabase migrations{' '}
          <code className="text-xs">006_asset_display_names.sql</code> and{' '}
          <code className="text-xs">007_asset_stop_loss.sql</code>. Using browser cache only until
          then.
        </p>
      )}
      {syncError && (
        <p className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-900 dark:text-red-100">
          {syncError}
        </p>
      )}
      <div className="grid gap-3 sm:grid-cols-3">
        <div className="rounded-xl border bg-card p-4 shadow-sm">
          <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Active signals
          </p>
          <p
            className={`mt-1 text-3xl font-bold tabular-nums ${
              activeAlertCount > 0 ? 'text-red-600' : 'text-emerald-600'
            }`}
          >
            {activeAlertCount}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">Unacknowledged stop breaches</p>
        </div>
        <div className="rounded-xl border bg-card p-4 shadow-sm">
          <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Armed
          </p>
          <p className="mt-1 text-3xl font-bold tabular-nums text-foreground">{armedCount}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            of {heldAssets.length} positions with stops set
          </p>
        </div>
        <div className="rounded-xl border bg-card p-4 shadow-sm">
          <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Ladder view
          </p>
          <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
            Dark line = live price. Colored bands = Relief / Retreat / Bailout. Edit thresholds
            below each chart; ack when you&apos;ve executed the sell.
          </p>
        </div>
      </div>

      {activeAlertCount > 0 ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold text-red-700 dark:text-red-300">
              <Bell className="h-4 w-4" aria-hidden />
              Action required
            </div>
            <Button type="button" size="sm" variant="secondary" onClick={acknowledgeAllActive}>
              Acknowledge all
            </Button>
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            {sorted
              .filter((row) => row.activeAlerts.length > 0)
              .map((row) => {
                const name = assetNameByKey[row.key] || row.asset.name || row.asset.symbol;
                return (
                  <div
                    key={`alert-${row.key}`}
                    className="rounded-xl border border-red-500/35 bg-gradient-to-br from-red-500/10 to-background p-4"
                  >
                    <p className="font-semibold">{name}</p>
                    <p className="text-xs text-muted-foreground">{row.asset.symbol}</p>
                    <div className="mt-3 space-y-2">
                      {row.activeAlerts.map((t) => (
                        <div
                          key={t.tierId}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-background/80 px-3 py-2 text-sm"
                        >
                          <div>
                            <span className={`font-medium ${TIER_UI[t.tierId].accent}`}>
                              {t.meta.labelZh}
                            </span>
                            <span className="text-muted-foreground"> · Sell {t.sellPct}%</span>
                            <span className="block text-xs text-muted-foreground">
                              {formatQty(t.sellQty, row.asset.marketType)} units
                            </span>
                          </div>
                          <Button
                            type="button"
                            size="sm"
                            onClick={() =>
                              t.stopPrice != null &&
                              t.sellPct != null &&
                              acknowledgeOne(row.key, t.tierId, t.stopPrice, t.sellPct)
                            }
                          >
                            <CheckCircle2 className="mr-1.5 h-4 w-4" />
                            Done
                          </Button>
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })}
          </div>
        </div>
      ) : (
        <div className="flex items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-900 dark:text-emerald-100">
          <ShieldCheck className="h-4 w-4 shrink-0" aria-hidden />
          {anyConfigured
            ? 'No unacknowledged stop signals — portfolio ladder is clear.'
            : 'Configure stop prices on the charts below to enable ladder alerts.'}
        </div>
      )}

      <div>
        <p className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
          Portfolio risk map
        </p>
        <div className="flex gap-2 overflow-x-auto pb-1">
          {sorted.map((row) => {
            const displayName =
              assetNameByKey[row.key] || row.asset.name || row.asset.symbol;
            const showSymbol =
              displayName !== row.asset.symbol && row.asset.symbol.length > 0;
            const sev = riskDotSeverity(row);
            return (
              <div
                key={`map-${row.key}`}
                className="flex min-w-[92px] max-w-[112px] flex-col items-center gap-1.5 rounded-lg border bg-card px-2 py-2"
                title={
                  showSymbol ? `${displayName} (${row.asset.symbol})` : displayName
                }
              >
                <MiniRiskBar
                  price={row.price}
                  minP={row.ladderMin}
                  maxP={row.ladderMax}
                  tiers={row.tiers}
                  severity={sev}
                />
                <div className="w-full text-center">
                  <p className="line-clamp-2 text-[10px] font-medium leading-snug text-foreground">
                    {displayName}
                  </p>
                  {showSymbol && (
                    <p className="mt-0.5 truncate text-[9px] text-muted-foreground">
                      {row.asset.symbol}
                    </p>
                  )}
                </div>
                {row.activeAlerts.length > 0 && (
                  <span className="rounded-full bg-red-600 px-1.5 text-[9px] font-bold text-white">
                    {row.activeAlerts.length}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      </div>

      <div className="grid gap-6 xl:grid-cols-2">
        {sorted.map((row) => {
          const { asset, key, currency, price, valueDisplay, tiers, activeAlerts } = row;
          const displayName = assetNameByKey[key] || asset.name || asset.symbol;
          const showEdit = expandedEdit[key] ?? false;
          const formatPrice = (n: number) => formatUnitPrice(n, asset.marketType, currency);

          return (
            <article
              key={key}
              className={`rounded-2xl border bg-card p-4 shadow-sm ${
                activeAlerts.length > 0 ? 'ring-2 ring-red-500/30' : ''
              }`}
            >
              <header className="mb-3 flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <h3 className="truncate text-lg font-semibold">{displayName}</h3>
                  <p className="text-xs text-muted-foreground">
                    {asset.symbol} · {asset.marketType}
                  </p>
                </div>
                <div className="flex shrink-0 items-start gap-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8 text-muted-foreground hover:text-destructive"
                    title="Remove all stop thresholds"
                    aria-label={`Remove all stops for ${displayName}`}
                    onClick={() => void deleteAssetStops(key)}
                  >
                    <Trash2 className="h-4 w-4" aria-hidden />
                  </Button>
                  <dl className="space-y-0.5 text-right">
                    <div className="flex items-baseline justify-end gap-2">
                      <dt className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                        Price
                      </dt>
                      <dd className="text-sm font-semibold tabular-nums text-foreground">
                        {formatPrice(price)}
                      </dd>
                    </div>
                    <div className="flex items-baseline justify-end gap-2">
                      <dt className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                        Value
                      </dt>
                      <dd className="tabular-nums">
                        <span className="block text-xs font-medium text-foreground/85">
                          {formatFullMoney(valueDisplay.amount, valueDisplay.currency)}
                        </span>
                        {valueDisplay.baseEquivalent != null && (
                          <span className="block text-[11px] text-muted-foreground">
                            ≈ {formatFullMoney(valueDisplay.baseEquivalent, normalizedBaseCurrency)}
                          </span>
                        )}
                      </dd>
                    </div>
                  </dl>
                </div>
              </header>

              <StopLossLadder
                currentPrice={price}
                tiers={tiers.map((t) => ({
                  tierId: t.tierId,
                  labelEn: t.meta.labelEn,
                  labelZh: t.meta.labelZh,
                  stopPrice: t.stopPrice,
                  sellPct: t.sellPct,
                  configured: t.configured,
                  triggered: t.triggered,
                  activeAlert: t.activeAlert,
                  acknowledged: t.acknowledged,
                }))}
                formatPrice={formatPrice}
              />

              <div className="mt-3 flex flex-wrap gap-2">
                {tiers.map((t) => {
                  if (!t.configured) {
                    return (
                      <span
                        key={t.tierId}
                        className="rounded-full border border-dashed px-2 py-0.5 text-[10px] text-muted-foreground"
                      >
                        {t.meta.labelZh}: not set
                      </span>
                    );
                  }
                  if (t.activeAlert) {
                    return (
                      <span
                        key={t.tierId}
                        className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${TIER_UI[t.tierId].chip}`}
                      >
                        {t.meta.labelZh}: sell {t.sellPct}%
                      </span>
                    );
                  }
                  if (t.acknowledged && t.triggered) {
                    return (
                      <span
                        key={t.tierId}
                        className="rounded-full bg-muted px-2 py-0.5 text-[10px] text-muted-foreground"
                      >
                        {t.meta.labelZh}: acked
                      </span>
                    );
                  }
                  return (
                    <span
                      key={t.tierId}
                      className="rounded-full bg-muted/60 px-2 py-0.5 text-[10px] text-muted-foreground"
                    >
                      {t.meta.labelZh}: armed
                    </span>
                  );
                })}
              </div>

              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="mt-3 w-full text-muted-foreground"
                onClick={() => setExpandedEdit((p) => ({ ...p, [key]: !showEdit }))}
              >
                <SlidersHorizontal className="mr-2 h-4 w-4" />
                {showEdit ? 'Hide thresholds' : 'Edit stop thresholds'}
              </Button>

              {showEdit && (
                <div className="mt-3 grid gap-2 sm:grid-cols-3">
                  {tiers.map((t) => {
                    const draft = drafts[key] || emptyDraft();
                    const ui = TIER_UI[t.tierId];
                    return (
                      <div
                        key={t.tierId}
                        className={`rounded-lg border p-2.5 ${ui.border} bg-muted/20`}
                      >
                        <p className={`text-xs font-semibold ${ui.accent}`}>
                          {t.meta.labelEn}
                        </p>
                        <p className="text-[10px] text-muted-foreground">{t.meta.labelZh}</p>
                        <div className="mt-2 space-y-1.5">
                          <div>
                            <Label htmlFor={`${key}-${t.tierId}-price`} className="text-[10px]">
                              Stop ({currency})
                            </Label>
                            <Input
                              id={`${key}-${t.tierId}-price`}
                              className="mt-0.5 h-8 text-xs"
                              inputMode="decimal"
                              placeholder="Price"
                              value={draft[t.tierId].price}
                              onChange={(e) =>
                                updateField(key, t.tierId, 'price', e.target.value)
                              }
                            />
                          </div>
                          <div>
                            <Label htmlFor={`${key}-${t.tierId}-pct`} className="text-[10px]">
                              Sell %
                            </Label>
                            <Input
                              id={`${key}-${t.tierId}-pct`}
                              className="mt-0.5 h-8 text-xs"
                              inputMode="decimal"
                              placeholder="%"
                              value={draft[t.tierId].sellPct}
                              onChange={(e) =>
                                updateField(key, t.tierId, 'sellPct', e.target.value)
                              }
                            />
                          </div>
                          {t.activeAlert && t.stopPrice != null && t.sellPct != null && (
                            <Button
                              type="button"
                              size="sm"
                              className="mt-1 h-7 w-full text-xs"
                              variant="secondary"
                              onClick={() =>
                                acknowledgeOne(key, t.tierId, t.stopPrice!, t.sellPct!)
                              }
                            >
                              Mark done
                            </Button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </article>
          );
        })}
      </div>

      {orphanSection}
    </div>
  );
}
