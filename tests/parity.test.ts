/**
 * Unit tests for the parity engine — the scoring logic StockPeg stands on.
 * Run: npm test   (tsx --test, node:test runner, no extra framework)
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  AlertState,
  DEFAULT_THRESHOLD_BPS,
  MIN_POOL_RESERVE_USD,
  dislocationBps,
  scoreParity,
  summarize,
  verdictFor,
} from "../src/parity.js";
import type { TokenSnapshot, PoolQuote } from "../src/coingecko.js";

function pool(over: Partial<PoolQuote> & { address: string }): PoolQuote {
  return {
    name: "X / USDC",
    dex: "raydium-clmm",
    priceUsd: 100,
    reserveUsd: 100_000,
    volume24hUsd: 50_000,
    priceChange24hPct: 0,
    url: "https://example.invalid",
    ...over,
  };
}

function snap(over: Partial<TokenSnapshot> & { mint: string }): TokenSnapshot {
  return {
    name: "Test xStock",
    symbol: "TESTx",
    decimals: 8,
    priceUsd: 100,
    fdvUsd: 1_000_000,
    marketCapUsd: 500_000,
    volume24hUsd: 100_000,
    priceChange24hPct: 0.5,
    coingeckoCoinId: "test-xstock",
    pools: [],
    fetchedAt: "2026-12-08T05:00:00.000Z",
    sourceUrl: "https://example.invalid",
    ...over,
  };
}

test("dislocationBps: basic math", () => {
  const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≈ ${b}`);
  close(dislocationBps(101, 100), 100); // +1% = +100 bps
  close(dislocationBps(99, 100), -100);
  close(dislocationBps(100.5, 100), 50);
  assert.equal(dislocationBps(100, 100), 0);
  assert.throws(() => dislocationBps(100, 0), /bad inputs/);
  assert.throws(() => dislocationBps(100, -5), /bad inputs/);
});

test("verdictFor: bands at 50 and at the threshold", () => {
  assert.equal(verdictFor(0, 100), "OK");
  assert.equal(verdictFor(49.9, 100), "OK");
  assert.equal(verdictFor(50, 100), "WATCH");
  assert.equal(verdictFor(99.9, 100), "WATCH");
  assert.equal(verdictFor(100, 100), "ALERT");
  assert.equal(verdictFor(500, 100), "ALERT");
  // A tighter per-token threshold moves the ALERT line.
  assert.equal(verdictFor(75, 75), "ALERT");
  assert.equal(verdictFor(75, 150), "WATCH");
});

test("scoreParity: reference mode — pool above reference is a premium", () => {
  const r = scoreParity(
    snap({
      mint: "M",
      priceUsd: 100,
      pools: [
        pool({ address: "P1", name: "TESTx / USDC", priceUsd: 101.2, reserveUsd: 200_000 }),
        pool({ address: "P2", name: "TESTx / USDC", dex: "orca", priceUsd: 99.9, reserveUsd: 50_000 }),
      ],
    }),
  );
  assert.equal(r.mode, "reference");
  assert.equal(r.referencePriceUsd, 100);
  assert.ok(Math.abs(r.worstBps - 120) < 1e-9);
  assert.equal(r.worstPool?.pool.address, "P1");
  assert.equal(r.worstPool?.direction, 1);
  assert.equal(r.cheapestPool?.pool.address, "P2");
  assert.equal(r.dearestPool?.pool.address, "P1");
  assert.equal(r.verdict, "ALERT");
  assert.ok(Math.abs((r.crossPoolSpreadBps ?? 0) - 130.13) < 0.01);
});

test("scoreParity: reference mode — pool below reference is a discount", () => {
  const r = scoreParity(
    snap({
      mint: "M",
      priceUsd: 350,
      pools: [pool({ address: "P1", priceUsd: 346.5, reserveUsd: 300_000 })],
    }),
  );
  assert.equal(r.mode, "reference");
  assert.ok(Math.abs(r.worstBps - -100) < 1e-9);
  assert.equal(r.worstPool?.direction, -1);
  assert.equal(r.verdict, "ALERT"); // |−100| >= 100 bps threshold
});

test("scoreParity: thin pools are excluded, not scored", () => {
  const r = scoreParity(
    snap({
      mint: "M",
      priceUsd: 100,
      pools: [
        pool({ address: "P1", priceUsd: 100.1, reserveUsd: 100_000 }),
        pool({ address: "P2", priceUsd: 120, reserveUsd: MIN_POOL_RESERVE_USD - 1 }),
        pool({ address: "P3", priceUsd: null, reserveUsd: 500_000 }),
      ],
    }),
  );
  assert.equal(r.pools.length, 1);
  assert.equal(r.excludedPools.length, 2);
  assert.ok(Math.abs(r.worstBps - 10) < 1e-9);
  assert.equal(r.verdict, "OK"); // the +20% thin pool must not trigger anything
  assert.match(r.excludedPools[0].excludeReason ?? "", /minimum/);
  assert.match(r.excludedPools[1].excludeReason ?? "", /no usable price/);
});

test("scoreParity: pool-vs-pool fallback when no reference price exists", () => {
  const r = scoreParity(
    snap({
      mint: "M",
      priceUsd: null,
      pools: [
        pool({ address: "P1", priceUsd: 100, reserveUsd: 500_000 }),
        pool({ address: "P2", priceUsd: 102, reserveUsd: 100_000 }),
      ],
    }),
  );
  assert.equal(r.mode, "pool-vs-pool");
  assert.equal(r.referencePriceUsd, 100); // deepest pool is the reference leg
  assert.ok(Math.abs(r.worstBps - 200) < 1e-9);
  assert.equal(r.verdict, "ALERT");
});

test("scoreParity: single-pool snapshot cannot compare — reports honestly", () => {
  const r = scoreParity(
    snap({
      mint: "M",
      priceUsd: null,
      pools: [pool({ address: "P1", priceUsd: 100, reserveUsd: 100_000 })],
    }),
  );
  assert.equal(r.mode, "single-pool");
  assert.equal(r.worstBps, 0);
  assert.equal(r.verdict, "OK");
});

test("scoreParity: no scorable pools at all", () => {
  const r = scoreParity(snap({ mint: "M", priceUsd: 100, pools: [] }));
  assert.equal(r.pools.length, 0);
  assert.equal(r.worstPool, null);
  assert.equal(r.verdict, "OK");
});

test("scoreParity: quote-leg pools are excluded, not scored on the other token's price", () => {
  const r = scoreParity(
    snap({
      mint: "M",
      priceUsd: 100,
      pools: [
        pool({ address: "P1", priceUsd: 100.2, reserveUsd: 100_000 }),
        // A pool where our token is the quote leg: priceUsd is null because
        // base_token_price_usd belongs to the OTHER token. Scoring it as
        // e.g. $0.001 would fabricate a −10000 bps "discount".
        pool({ address: "P2", name: "OTHER / TESTx", priceUsd: null, reserveUsd: 900_000, notBaseToken: true }),
      ],
    }),
  );
  assert.equal(r.pools.length, 1);
  assert.equal(r.excludedPools.length, 1);
  assert.match(r.excludedPools[0].excludeReason ?? "", /quote leg/);
  assert.ok(Math.abs(r.worstBps - 20) < 1e-9);
  assert.equal(r.verdict, "OK");
});

test("AlertState: hysteresis — fire, hold, re-arm, clear", () => {
  const s = new AlertState();
  assert.equal(s.update("M", 50, DEFAULT_THRESHOLD_BPS), "none");
  assert.equal(s.update("M", 100, DEFAULT_THRESHOLD_BPS), "fire");
  assert.equal(s.isAlerting("M"), true);
  // Still above the re-arm line (60 bps) but below the threshold: hold, no re-fire.
  assert.equal(s.update("M", 99, DEFAULT_THRESHOLD_BPS), "hold");
  assert.equal(s.update("M", 61, DEFAULT_THRESHOLD_BPS), "hold");
  assert.equal(s.update("M", 59.9, DEFAULT_THRESHOLD_BPS), "clear");
  assert.equal(s.isAlerting("M"), false);
  // Now it can fire again on a fresh crossing.
  assert.equal(s.update("M", 150, DEFAULT_THRESHOLD_BPS), "fire");
  // Independent per mint.
  assert.equal(s.update("OTHER", 200, DEFAULT_THRESHOLD_BPS), "fire");
  assert.equal(s.isAlerting("M"), true);
  // JSON round-trip (persisted to data/alert-state.json).
  const restored = AlertState.fromJSON(s.toJSON());
  assert.equal(restored.isAlerting("M"), true);
  assert.equal(restored.isAlerting("OTHER"), true);
});

test("summarize: one-liner carries verdict, bps and mode", () => {
  const r = scoreParity(
    snap({
      mint: "M",
      priceUsd: 100,
      pools: [pool({ address: "P1", priceUsd: 101.5, reserveUsd: 100_000 })],
    }),
  );
  const line = summarize(r);
  assert.match(line, /TESTx: ALERT/);
  assert.match(line, /\+150\.0 bps/);
  assert.match(line, /mode=reference/);
});
