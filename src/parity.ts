/**
 * Parity math — the dislocation engine of StockPeg.
 *
 * A tokenized stock should trade at (or very near) the price of the share it
 * tracks. StockPeg measures dislocation two ways:
 *
 *   MODE "reference" (primary): each DEX pool's price vs the CoinGecko
 *     aggregated reference price for the same token (`price_usd` on the
 *     token endpoint — an aggregate across all pools). A pool printing
 *     1% above/below the reference is dislocated.
 *   MODE "pool-vs-pool" (fallback, only when no reference price exists):
 *     the deepest pool's price vs the second-deepest pool's price.
 *
 * Pools with < $5,000 reserve are ignored for scoring (too thin to matter,
 * and thin pools print noise) but are still listed in briefs as excluded.
 *
 * Verdict bands (basis points of dislocation, |bps|):
 *   < 50 bps   OK      — inside normal market-open noise
 *   50–150     WATCH   — widening, worth watching
 *   > 150      ALERT   — dislocated; brief + Blink
 * The alert threshold is configurable per token in config/watchlist.json
 * (default 100 bps = 1.0%). Hysteresis: an alert fires when dislocation
 * crosses above the threshold and only re-arms once it falls below
 * threshold × 0.6, so a token hovering at the line does not spam briefs.
 *
 * This module is pure (no I/O) and fully unit-tested in tests/parity.test.ts.
 */

import type { PoolQuote, TokenSnapshot } from "./coingecko.js";

export const MIN_POOL_RESERVE_USD = 5_000;
export const DEFAULT_THRESHOLD_BPS = 100; // 1.0%
export const REARM_FACTOR = 0.6;

export type ParityMode = "reference" | "pool-vs-pool" | "single-pool";
export type Verdict = "OK" | "WATCH" | "ALERT";

export interface PoolDislocation {
  pool: PoolQuote;
  /** Signed dislocation in basis points vs the comparison price. */
  bps: number;
  /** +1 pool is at a premium, -1 at a discount, 0 flat. */
  direction: 1 | -1 | 0;
  excluded: boolean;
  excludeReason?: string;
}

export interface ParityResult {
  mint: string;
  name: string;
  symbol: string;
  mode: ParityMode;
  /** The comparison price: CoinGecko reference, or the deepest pool. */
  referencePriceUsd: number | null;
  referenceLabel: string;
  /** Worst (largest absolute) dislocation among scored pools. */
  worstBps: number;
  worstPool: PoolDislocation | null;
  /** Cheapest pool to buy on (lowest price) — the actionable venue. */
  cheapestPool: PoolDislocation | null;
  /** Most expensive pool — the venue to sell into. */
  dearestPool: PoolDislocation | null;
  /** Spread between cheapest and dearest scored pool, in bps. */
  crossPoolSpreadBps: number | null;
  pools: PoolDislocation[];
  excludedPools: PoolDislocation[];
  verdict: Verdict;
  thresholdBps: number;
  fetchedAt: string;
  sourceUrl: string;
}

/** Signed dislocation in basis points: (price − reference) / reference × 10_000. */
export function dislocationBps(price: number, reference: number): number {
  if (!Number.isFinite(price) || !Number.isFinite(reference) || reference <= 0) {
    throw new Error(`dislocationBps: bad inputs price=${price} reference=${reference}`);
  }
  return ((price - reference) / reference) * 10_000;
}

export function verdictFor(worstAbsBps: number, thresholdBps: number): Verdict {
  if (worstAbsBps >= thresholdBps) return "ALERT";
  if (worstAbsBps >= 50) return "WATCH";
  return "OK";
}

/**
 * Score one token snapshot. Pure function — no network, no clock.
 * `thresholdBps` comes from the watchlist entry for this token.
 */
export function scoreParity(
  snap: TokenSnapshot,
  thresholdBps: number = DEFAULT_THRESHOLD_BPS,
): ParityResult {
  const scored: PoolDislocation[] = [];
  const excluded: PoolDislocation[] = [];

  for (const pool of snap.pools) {
    if (pool.priceUsd == null || !Number.isFinite(pool.priceUsd) || pool.priceUsd <= 0) {
      excluded.push({
        pool,
        bps: 0,
        direction: 0,
        excluded: true,
        excludeReason: pool.notBaseToken
          ? "tracked token is the quote leg of this pool — its price is the other token's"
          : "no usable price from CoinGecko",
      });
      continue;
    }
    if (pool.reserveUsd < MIN_POOL_RESERVE_USD) {
      excluded.push({
        pool,
        bps: 0,
        direction: 0,
        excluded: true,
        excludeReason: `reserve $${pool.reserveUsd.toFixed(0)} < $${MIN_POOL_RESERVE_USD.toLocaleString()} minimum`,
      });
      continue;
    }
    scored.push({ pool, bps: 0, direction: 0, excluded: false });
  }

  let mode: ParityMode;
  let referencePriceUsd: number | null;
  let referenceLabel: string;

  if (snap.priceUsd != null && Number.isFinite(snap.priceUsd) && snap.priceUsd > 0) {
    mode = "reference";
    referencePriceUsd = snap.priceUsd;
    referenceLabel = "CoinGecko reference price (aggregated across pools)";
  } else if (scored.length >= 2) {
    mode = "pool-vs-pool";
    const deepest = [...scored].sort((a, b) => b.pool.reserveUsd - a.pool.reserveUsd)[0];
    referencePriceUsd = deepest.pool.priceUsd;
    referenceLabel = `Deepest pool (${deepest.pool.name} on ${deepest.pool.dex})`;
  } else {
    mode = "single-pool";
    referencePriceUsd = scored[0]?.pool.priceUsd ?? null;
    referenceLabel = "Only one scorable pool — no comparison available";
  }

  for (const d of scored) {
    if (referencePriceUsd != null && d.pool.priceUsd != null) {
      d.bps = dislocationBps(d.pool.priceUsd, referencePriceUsd);
      d.direction = d.bps > 0.5 ? 1 : d.bps < -0.5 ? -1 : 0;
    }
  }

  // In pool-vs-pool mode the deepest pool IS the reference, so its bps is 0
  // by construction — that is correct, it is the comparison leg.

  const byAbs = [...scored].sort((a, b) => Math.abs(b.bps) - Math.abs(a.bps));
  const worstPool = byAbs[0] ?? null;
  const worstBps = worstPool ? worstPool.bps : 0;

  const byPrice = [...scored].sort(
    (a, b) => (a.pool.priceUsd ?? Infinity) - (b.pool.priceUsd ?? Infinity),
  );
  const cheapestPool = byPrice[0] ?? null;
  const dearestPool = byPrice[byPrice.length - 1] ?? null;
  const crossPoolSpreadBps =
    cheapestPool && dearestPool && cheapestPool !== dearestPool && referencePriceUsd
      ? dislocationBps(dearestPool.pool.priceUsd!, cheapestPool.pool.priceUsd!)
      : null;

  const verdict =
    scored.length === 0 ? "OK" : verdictFor(Math.abs(worstBps), thresholdBps);

  return {
    mint: snap.mint,
    name: snap.name,
    symbol: snap.symbol,
    mode,
    referencePriceUsd,
    referenceLabel,
    worstBps,
    worstPool,
    cheapestPool,
    dearestPool,
    crossPoolSpreadBps,
    pools: scored,
    excludedPools: excluded,
    verdict,
    thresholdBps,
    fetchedAt: snap.fetchedAt,
    sourceUrl: snap.sourceUrl,
  };
}

/**
 * Hysteresis state machine for alerts.
 *   fire  when |bps| >= threshold (and not already alerting)
 *   clear when |bps| <  threshold × REARM_FACTOR (0.6)
 * Between the two lines the state holds, so a token hovering at the
 * threshold does not flap between ALERT and OK every poll.
 */
export class AlertState {
  private alerting = new Set<string>();

  /** Returns "fire" | "clear" | "hold" | "none" for this poll. */
  update(mint: string, worstAbsBps: number, thresholdBps: number): "fire" | "clear" | "hold" | "none" {
    const isAlerting = this.alerting.has(mint);
    if (!isAlerting && worstAbsBps >= thresholdBps) {
      this.alerting.add(mint);
      return "fire";
    }
    if (isAlerting && worstAbsBps < thresholdBps * REARM_FACTOR) {
      this.alerting.delete(mint);
      return "clear";
    }
    if (isAlerting) return "hold";
    return "none";
  }

  isAlerting(mint: string): boolean {
    return this.alerting.has(mint);
  }

  toJSON(): Record<string, boolean> {
    return Object.fromEntries([...this.alerting].map((m) => [m, true]));
  }

  static fromJSON(data: Record<string, boolean>): AlertState {
    const s = new AlertState();
    for (const [m, v] of Object.entries(data)) if (v) s.alerting.add(m);
    return s;
  }
}

/** Human-readable one-liner for a parity result (CLI / logs / Telegram). */
export function summarize(r: ParityResult): string {
  const sign = r.worstBps >= 0 ? "+" : "";
  const dir =
    r.worstPool?.direction === 1
      ? "premium"
      : r.worstPool?.direction === -1
        ? "discount"
        : "flat";
  const ref =
    r.referencePriceUsd != null ? `$${r.referencePriceUsd.toFixed(4)}` : "n/a";
  return (
    `${r.symbol}: ${r.verdict} — worst ${sign}${r.worstBps.toFixed(1)} bps (${dir}) ` +
    `on ${r.worstPool?.pool.name ?? "no pool"} vs ref ${ref} ` +
    `[mode=${r.mode}, pools scored=${r.pools.length}, excluded=${r.excludedPools.length}]`
  );
}
