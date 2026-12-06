import type { AssetRow } from '@/components/position-optimization/types';
import { assetRowKey } from '@/components/position-optimization/types';
import { quoteCurrencyForMarket } from '@/lib/market-currency';
import { MIN_OPEN_POSITION_QTY } from '@/lib/open-position';
import { isAssetEligibleForStopLoss } from '@/lib/stop-loss-config';

/** Holdings card snapshot — same source as portfolio table after a trade. */
export interface LiveHoldingSnapshot {
  key?: string;
  symbol: string;
  market_type: string;
  quantity: number;
  price?: number;
  value?: number;
  currency?: string;
  name?: string;
  tag?: string;
}

function liveToAssetRow(h: LiveHoldingSnapshot, analytics?: AssetRow): AssetRow {
  const marketType = h.market_type.trim().toUpperCase();
  const symbol = h.symbol.trim().toUpperCase();
  const qty = Number(h.quantity);
  const price = Number(h.price ?? analytics?.currentPrice ?? 0);
  return {
    symbol,
    name: h.name?.trim() || analytics?.name || symbol,
    marketType,
    tag: h.tag?.trim() || analytics?.tag || 'Uncategorized',
    currentValue: Number(h.value ?? analytics?.currentValue ?? 0),
    allocationPct: analytics?.allocationPct ?? 0,
    realizedPnL: analytics?.realizedPnL ?? 0,
    unrealizedPnL: analytics?.unrealizedPnL ?? 0,
    totalPnL: analytics?.totalPnL ?? 0,
    costBasis: analytics?.costBasis ?? 0,
    investedCapital: analytics?.investedCapital ?? 0,
    returnPct: analytics?.returnPct ?? 0,
    avgHoldingDays: analytics?.avgHoldingDays ?? 0,
    trades: analytics?.trades ?? 0,
    winRate: analytics?.winRate ?? 0,
    hasOpenPosition: true,
    quantity: qty,
    currentPrice: price,
    priceCurrency: h.currency || analytics?.priceCurrency || quoteCurrencyForMarket(marketType),
  };
}

/**
 * Build Stops ladder rows from live holdings (authoritative after trades),
 * analytics breakdown (PnL/tags), and optional server open-position keys.
 */
export function mergeHeldAssetsForStops(
  analyticsAssets: AssetRow[],
  liveHoldings: LiveHoldingSnapshot[] | undefined,
  openPositionKeySet: ReadonlySet<string> | null,
  serverOpenPositions?: LiveHoldingSnapshot[] | null
): AssetRow[] {
  const analyticsByKey = new Map<string, AssetRow>();
  for (const a of analyticsAssets) {
    analyticsByKey.set(assetRowKey(a.symbol, a.marketType), a);
  }

  const liveByKey = new Map<string, LiveHoldingSnapshot>();
  for (const p of serverOpenPositions || []) {
    liveByKey.set(p.key || assetRowKey(p.symbol, p.market_type), {
      symbol: p.symbol,
      market_type: p.market_type,
      quantity: p.quantity,
    });
  }
  for (const h of liveHoldings || []) {
    if (h.market_type === 'CASH') continue;
    const qty = Number(h.quantity);
    if (!Number.isFinite(qty) || qty <= MIN_OPEN_POSITION_QTY) continue;
    if (!isAssetEligibleForStopLoss(h.symbol, h.market_type)) continue;
    liveByKey.set(assetRowKey(h.symbol, h.market_type), h);
  }

  const openKeys = new Set<string>();
  if (openPositionKeySet) {
    for (const key of openPositionKeySet) {
      if (isAssetKeyEligible(key)) openKeys.add(key);
    }
  }
  for (const key of liveByKey.keys()) {
    openKeys.add(key);
  }
  if (openKeys.size === 0 && openPositionKeySet === null && liveByKey.size === 0) {
    for (const a of analyticsAssets) {
      const key = assetRowKey(a.symbol, a.marketType);
      if (!isAssetEligibleForStopLoss(a.symbol, a.marketType)) continue;
      const qty = Number(a.quantity ?? 0);
      if (a.hasOpenPosition === false) continue;
      if (qty > MIN_OPEN_POSITION_QTY) openKeys.add(key);
    }
  }

  const rows: AssetRow[] = [];
  for (const key of openKeys) {
    if (openPositionKeySet && !openPositionKeySet.has(key) && !liveByKey.has(key)) {
      continue;
    }
    const live = liveByKey.get(key);
    const analytics = analyticsByKey.get(key);
    if (!live && !analytics) continue;
    if (live) {
      rows.push(liveToAssetRow(live, analytics));
      continue;
    }
    if (!analytics) continue;
    if (analytics.hasOpenPosition === false) continue;
    const qty = Number(analytics.quantity ?? 0);
    if (qty <= MIN_OPEN_POSITION_QTY) continue;
    rows.push({ ...analytics, hasOpenPosition: true });
  }

  return rows.sort((a, b) => b.currentValue - a.currentValue);
}

function isAssetKeyEligible(assetKey: string): boolean {
  const colon = assetKey.indexOf(':');
  if (colon <= 0) return false;
  const symbol = assetKey.slice(0, colon);
  const market = assetKey.slice(colon + 1);
  return isAssetEligibleForStopLoss(symbol, market);
}