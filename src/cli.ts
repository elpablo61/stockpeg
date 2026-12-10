#!/usr/bin/env node
/**
 * StockPeg CLI.
 *
 *   npx tsx src/cli.ts scan <mint>    live parity scan, human-readable
 *   npx tsx src/cli.ts brief <mint>   scan + write a grounded brief to briefs/
 *   npx tsx src/cli.ts board          print the ranked parity board
 *   npx tsx src/cli.ts watch          run the autonomous watchdog loop
 *
 * No API key needed: keyless CoinGecko mode + public Solana RPC by default.
 */

import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { CoinGeckoClient } from "./coingecko.js";
import { SolanaReader } from "./solana.js";
import { formatUnits, getQuote, suggestedTrade, usdToInputAmount } from "./jupiter.js";
import {
  BRIEFS_DIR,
  loadWatchlist,
  renderBrief,
  runWatchdog,
  scanWatchlist,
} from "./watchdog.js";
import { DEFAULT_THRESHOLD_BPS, scoreParity, summarize } from "./parity.js";

const cg = new CoinGeckoClient();
const sol = new SolanaReader();

function usage(): never {
  console.log(`StockPeg CLI — mode: ${cg.modeLabel}
Usage:
  scan <mint>    live parity scan for one mint
  brief <mint>   scan + write a grounded brief to briefs/
  board          print the ranked parity board for the watchlist
  watch          run the autonomous watchdog loop (polls every ${process.env.WATCH_INTERVAL_MINUTES ?? 5} min)`);
  process.exit(1);
}

async function cmdScan(mint: string): Promise<void> {
  const entry = loadWatchlist().find((e) => e.mint === mint);
  const snap = await cg.getToken(mint);
  const parity = scoreParity(snap, entry?.thresholdBps ?? DEFAULT_THRESHOLD_BPS);
  console.log(summarize(parity));
  console.log(`  reference: $${parity.referencePriceUsd?.toFixed(4) ?? "n/a"} (${parity.referenceLabel})`);
  console.log(`  24h volume: $${snap.volume24hUsd?.toLocaleString("en-US") ?? "n/a"} · mcap $${snap.marketCapUsd?.toLocaleString("en-US") ?? "n/a"} · FDV $${snap.fdvUsd?.toLocaleString("en-US") ?? "n/a"}`);
  for (const d of parity.pools) {
    const sign = d.bps >= 0 ? "+" : "";
    console.log(
      `  ${d.pool.name} [${d.pool.dex}] $${d.pool.priceUsd!.toFixed(4)}  ${sign}${d.bps.toFixed(1)} bps  reserve $${d.pool.reserveUsd.toLocaleString("en-US", { maximumFractionDigits: 0 })}`,
    );
  }
  for (const d of parity.excludedPools) {
    console.log(`  ${d.pool.name} [${d.pool.dex}] EXCLUDED: ${d.excludeReason}`);
  }
  if (parity.crossPoolSpreadBps != null) {
    console.log(`  cross-pool spread: ${parity.crossPoolSpreadBps.toFixed(1)} bps`);
  }
  console.log(`  source: ${snap.sourceUrl}`);
}

async function cmdBrief(mint: string): Promise<void> {
  const entry = loadWatchlist().find((e) => e.mint === mint);
  const snap = await cg.getToken(mint);
  const parity = scoreParity(snap, entry?.thresholdBps ?? DEFAULT_THRESHOLD_BPS);
  let mintInfo = null;
  try {
    mintInfo = await sol.getMintInfo(mint);
  } catch (err) {
    console.error(`  (Solana RPC read failed, continuing without mint info: ${(err as Error).message})`);
  }
  // Live Jupiter quote for a $100 suggested trade, best-effort.
  // Sized in USD for both directions so the brief reads correctly.
  let quote = null;
  try {
    const trade = suggestedTrade(parity.worstBps, mint);
    const refPrice = parity.referencePriceUsd ?? snap.priceUsd;
    if (refPrice) {
      const inAmount = usdToInputAmount(trade.direction, 100, refPrice, snap.decimals);
      const q = await getQuote(trade.inputMint, trade.outputMint, inAmount, 50);
      const inDisplay =
        trade.direction === "buy"
          ? `$100 USDC`
          : `${formatUnits(inAmount, snap.decimals)} ${parity.symbol}`;
      const outDisplay =
        trade.direction === "buy"
          ? `${formatUnits(q.outAmount, snap.decimals)} ${parity.symbol}`
          : `$${formatUnits(q.outAmount, 6)} USDC`;
      quote = { direction: trade.direction, usdAmount: 100, inDisplay, outDisplay, priceImpactPct: q.priceImpactPct };
      console.log(`  jupiter quote: ${inDisplay} → ${outDisplay} (impact ${q.priceImpactPct}%)`);
    }
  } catch (err) {
    console.error(`  (Jupiter quote failed, brief continues without it: ${(err as Error).message})`);
  }
  const brief = renderBrief(parity, snap, mintInfo, quote);
  mkdirSync(BRIEFS_DIR, { recursive: true });
  const fname = `${new Date().toISOString().slice(0, 10)}-${parity.symbol.toLowerCase()}-dislocation.md`;
  const path = join(BRIEFS_DIR, fname);
  writeFileSync(path, brief);
  console.log(summarize(parity));
  console.log(`brief written: ${path}`);
}

async function cmdBoard(): Promise<void> {
  const outcomes = await scanWatchlist({ cg, sol, writeBriefs: false });
  const rows = [...outcomes].sort((a, b) => Math.abs(b.parity.worstBps) - Math.abs(a.parity.worstBps));
  console.log("\nStockPeg parity board — ranked by |dislocation| (bps)");
  console.log("=".repeat(96));
  console.log(`${"SYMBOL".padEnd(8)} ${"VERDICT".padEnd(8)} ${"DISLOC".padStart(9)}  ${"MODE".padEnd(10)} ${"REFERENCE".padStart(11)}  ${"CHEAPEST VENUE".padEnd(28)} 24H VOL`);
  for (const o of rows) {
    const p = o.parity;
    const sign = p.worstBps >= 0 ? "+" : "";
    console.log(
      `${p.symbol.padEnd(8)} ${p.verdict.padEnd(8)} ${`${sign}${p.worstBps.toFixed(1)}`.padStart(9)}  ` +
        `${p.mode.padEnd(10)} $${(p.referencePriceUsd ?? 0).toFixed(2).padStart(10)}  ` +
        `${(p.cheapestPool?.pool.name ?? "—").padEnd(28)} $${(o.snapshot.volume24hUsd ?? 0).toLocaleString("en-US", { maximumFractionDigits: 0 })}`,
    );
  }
  console.log("=".repeat(96));
  console.log("Data by CoinGecko API.");
}

async function main(): Promise<void> {
  const [cmd, arg] = process.argv.slice(2);
  try {
    if (cmd === "scan" && arg) await cmdScan(arg);
    else if (cmd === "brief" && arg) await cmdBrief(arg);
    else if (cmd === "board") await cmdBoard();
    else if (cmd === "watch") await runWatchdog();
    else usage();
  } catch (err) {
    console.error(`error: ${(err as Error).message}`);
    process.exit(1);
  }
}

await main();
