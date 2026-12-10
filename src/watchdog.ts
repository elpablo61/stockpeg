/**
 * Watchdog — the autonomous loop.
 *
 * Every poll (default 5 min, WATCH_INTERVAL_MINUTES):
 *   1. fetch the whole watchlist from CoinGecko (batch prices + per-token
 *      top pools), 2. score parity, 3. on a hysteresis "fire" write a
 *      grounded markdown brief to briefs/ (every number cites its source)
 *      and optionally ping Telegram, 4. refresh data/board.json so the
 *      dashboard always shows the latest parity board.
 *
 * No keys are needed to run: keyless CoinGecko mode + public Solana RPC.
 * Telegram is off by default (needs TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID).
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { CoinGeckoClient, type TokenSnapshot } from "./coingecko.js";
import { SolanaReader } from "./solana.js";
import {
  AlertState,
  DEFAULT_THRESHOLD_BPS,
  scoreParity,
  summarize,
  type ParityResult,
} from "./parity.js";

export interface WatchlistEntry {
  symbol: string;
  name: string;
  mint: string;
  /** Alert threshold in basis points (default 100 = 1.0%). */
  thresholdBps?: number;
  note?: string;
}

export interface BoardRow {
  symbol: string;
  name: string;
  mint: string;
  verdict: string;
  mode: string;
  referencePriceUsd: number | null;
  worstBps: number;
  worstPool: string | null;
  cheapestPool: string | null;
  crossPoolSpreadBps: number | null;
  poolsScored: number;
  poolsExcluded: number;
  volume24hUsd: number | null;
  fetchedAt: string;
  sourceUrl: string;
}

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const BRIEFS_DIR = join(ROOT, "briefs");
export const DATA_DIR = join(ROOT, "data");
export const STATE_FILE = join(DATA_DIR, "alert-state.json");
export const BOARD_FILE = join(DATA_DIR, "board.json");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function loadWatchlist(): WatchlistEntry[] {
  const raw = readFileSync(join(ROOT, "config", "watchlist.json"), "utf-8");
  return JSON.parse(raw) as WatchlistEntry[];
}

export function loadAlertState(): AlertState {
  try {
    if (existsSync(STATE_FILE)) {
      return AlertState.fromJSON(JSON.parse(readFileSync(STATE_FILE, "utf-8")));
    }
  } catch {
    /* corrupt state → start fresh */
  }
  return new AlertState();
}

export function saveAlertState(s: AlertState): void {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(s.toJSON(), null, 2));
}

export function boardRow(r: ParityResult, volume24hUsd: number | null): BoardRow {
  return {
    symbol: r.symbol,
    name: r.name,
    mint: r.mint,
    verdict: r.verdict,
    mode: r.mode,
    referencePriceUsd: r.referencePriceUsd,
    worstBps: r.worstBps,
    worstPool: r.worstPool ? `${r.worstPool.pool.name} (${r.worstPool.pool.dex})` : null,
    cheapestPool: r.cheapestPool ? `${r.cheapestPool.pool.name} (${r.cheapestPool.pool.dex})` : null,
    crossPoolSpreadBps: r.crossPoolSpreadBps,
    poolsScored: r.pools.length,
    poolsExcluded: r.excludedPools.length,
    volume24hUsd,
    fetchedAt: r.fetchedAt,
    sourceUrl: r.sourceUrl,
  };
}

export function writeBoard(rows: BoardRow[]): void {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(
    BOARD_FILE,
    JSON.stringify({ updatedAt: new Date().toISOString(), rows }, null, 2),
  );
}

export function listBriefs(): string[] {
  if (!existsSync(BRIEFS_DIR)) return [];
  const live = readdirSync(BRIEFS_DIR)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .reverse();
  // Sample briefs (real briefs generated from live data) are shown too,
  // prefixed so the API route can find them under briefs/samples/.
  const samplesDir = join(BRIEFS_DIR, "samples");
  const samples = existsSync(samplesDir)
    ? readdirSync(samplesDir)
        .filter((f) => f.endsWith(".md"))
        .sort()
        .reverse()
        .map((f) => `samples/${f}`)
    : [];
  return [...live, ...samples];
}

/**
 * Render a grounded brief. EVERY number in the body is followed by its
 * source link — a brief with an uncited number is a bug.
 */
export function renderBrief(
  r: ParityResult,
  snap: TokenSnapshot,
  mintInfo: { supplyUi: number | null; mintAuthority: string | null; freezeAuthority: string | null } | null,
  quote: {
    direction: "buy" | "sell";
    usdAmount: number;
    inDisplay: string;
    outDisplay: string;
    priceImpactPct: string;
  } | null,
): string {
  const stamp = new Date(r.fetchedAt);
  const date = stamp.toISOString().slice(0, 10);
  const time = stamp.toISOString().slice(11, 19);
  const sign = r.worstBps >= 0 ? "+" : "";
  const dirWord = r.worstBps > 0.5 ? "premium" : r.worstBps < -0.5 ? "discount" : "flat";
  const gt = `https://www.geckoterminal.com/solana/tokens/${r.mint}`;
  const lines: string[] = [];
  lines.push(`# ${r.symbol} parity brief — ${date} ${time} UTC`);
  lines.push("");
  lines.push(
    `**Verdict: ${r.verdict}** — ${r.symbol} (${r.name}) is trading at a ` +
      `${sign}${r.worstBps.toFixed(1)} bps ${dirWord} on its worst pool versus the ` +
      `CoinGecko reference price. Threshold for this token: ${r.thresholdBps} bps ` +
      `(${r.mode} mode).`,
  );
  lines.push("");
  lines.push("## Prices (all from CoinGecko Onchain, fetched " + r.fetchedAt + ")");
  lines.push("");
  lines.push(
    `- Reference price: **$${r.referencePriceUsd?.toFixed(4) ?? "n/a"}** — ${r.referenceLabel} ([source](${gt}))`,
  );
  lines.push(
    `- 24h volume: **$${snap.volume24hUsd?.toLocaleString("en-US", { maximumFractionDigits: 0 }) ?? "n/a"}** ([source](${gt}))`,
  );
  lines.push(
    `- Market cap: **$${snap.marketCapUsd?.toLocaleString("en-US", { maximumFractionDigits: 0 }) ?? "n/a"}**; FDV: **$${snap.fdvUsd?.toLocaleString("en-US", { maximumFractionDigits: 0 }) ?? "n/a"}** ([source](${gt}))`,
  );
  if (mintInfo) {
    lines.push(
      `- On-chain supply: **${mintInfo.supplyUi?.toLocaleString("en-US") ?? "n/a"} ${r.symbol}** (Solana RPC, [Solscan](https://solscan.io/token/${r.mint}))`,
    );
    lines.push(
      `- Mint authority: ${mintInfo.mintAuthority ? `\`${mintInfo.mintAuthority.slice(0, 8)}…\`` : "none (revoked)"}; freeze authority: ${mintInfo.freezeAuthority ? `\`${mintInfo.freezeAuthority.slice(0, 8)}…\`` : "none (revoked)"} (Solana RPC)`,
    );
  }
  lines.push("");
  lines.push("## Pools");
  lines.push("");
  lines.push("| Pool | DEX | Price (USD) | Dislocation vs ref | Reserve (USD) | 24h volume |");
  lines.push("|---|---|---|---|---|---|");
  for (const d of r.pools) {
    const p = d.pool;
    const bps = `${d.bps >= 0 ? "+" : ""}${d.bps.toFixed(1)} bps`;
    lines.push(
      `| [${p.name}](${p.url}) | ${p.dex} | $${p.priceUsd!.toFixed(4)} | ${bps} | $${p.reserveUsd.toLocaleString("en-US", { maximumFractionDigits: 0 })} | $${p.volume24hUsd.toLocaleString("en-US", { maximumFractionDigits: 0 })} |`,
    );
  }
  for (const d of r.excludedPools) {
    lines.push(
      `| [${d.pool.name}](${d.pool.url}) | ${d.pool.dex} | $${d.pool.priceUsd?.toFixed(4) ?? "n/a"} | *excluded: ${d.excludeReason}* | $${d.pool.reserveUsd.toLocaleString("en-US", { maximumFractionDigits: 0 })} | — |`,
    );
  }
  lines.push("");
  if (r.cheapestPool && r.dearestPool && r.crossPoolSpreadBps != null) {
    lines.push(
      `Cheapest venue to buy: **${r.cheapestPool.pool.name}** ($${r.cheapestPool.pool.priceUsd!.toFixed(4)}). ` +
        `Dearest venue: **${r.dearestPool.pool.name}** ($${r.dearestPool.pool.priceUsd!.toFixed(4)}). ` +
        `Cross-pool spread: **${r.crossPoolSpreadBps.toFixed(1)} bps**.`,
    );
    lines.push("");
  }
  if (quote) {
    lines.push("## Suggested action (Jupiter quote, live)");
    lines.push("");
    const action = quote.direction;
    lines.push(
      `- A $${quote.usdAmount} ${action} of ${r.symbol} via Jupiter quotes **${quote.outDisplay}** ` +
        `(paying ${quote.inDisplay}; price impact ${quote.priceImpactPct}%). ` +
        `Source: Jupiter Swap API v1, fetched at brief time.`,
    );
    lines.push(
      `- One-click Blink: \`/api/actions/arb/${r.mint}\` on this server — the Action builds the same swap for your wallet to sign.`,
    );
    lines.push("");
  }
  lines.push("## What this is not");
  lines.push("");
  lines.push(
    "This is a price-parity signal, not a safety verdict. StockPeg does not " +
      "score rug risk, honeypots, or token safety — a dislocated pool can still " +
      "be a bad token, and a perfectly-pegged pool can still be one. " +
      "Dislocation usually widens when the underlying stock market is closed " +
      "(nights/weekends) and narrows when it reopens; treat off-hours prints accordingly.",
  );
  lines.push("");
  lines.push("---");
  lines.push(
    `*Data by CoinGecko API. Token: [GeckoTerminal](${gt}) · [Solscan](https://solscan.io/token/${r.mint}). ` +
      `Generated by StockPeg (autonomous watchdog), ${r.fetchedAt}. Not financial advice.*`,
  );
  return lines.join("\n");
}

export async function sendTelegram(text: string): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return;
  await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: "Markdown", disable_web_page_preview: true }),
  });
}

export interface ScanOutcome {
  entry: WatchlistEntry;
  snapshot: TokenSnapshot;
  parity: ParityResult;
  alertEvent: "fire" | "clear" | "hold" | "none";
  briefPath: string | null;
}

export async function scanWatchlist(opts?: {
  cg?: CoinGeckoClient;
  sol?: SolanaReader;
  entries?: WatchlistEntry[];
  alerts?: AlertState;
  writeBriefs?: boolean;
}): Promise<ScanOutcome[]> {
  const cg = opts?.cg ?? new CoinGeckoClient();
  const sol = opts?.sol ?? new SolanaReader();
  const entries = opts?.entries ?? loadWatchlist();
  const alerts = opts?.alerts ?? loadAlertState();
  const writeBriefs = opts?.writeBriefs ?? true;
  const outcomes: ScanOutcome[] = [];

  for (const entry of entries) {
    const threshold = entry.thresholdBps ?? DEFAULT_THRESHOLD_BPS;
    let snap: TokenSnapshot;
    try {
      snap = await cg.getToken(entry.mint);
    } catch (err) {
      console.error(`[watchdog] ${entry.symbol}: CoinGecko fetch failed: ${(err as Error).message}`);
      continue;
    }
    const parity = scoreParity(snap, threshold);
    const event = alerts.update(entry.mint, Math.abs(parity.worstBps), threshold);
    let briefPath: string | null = null;

    if (event === "fire" && writeBriefs) {
      let mintInfo = null;
      try {
        mintInfo = await sol.getMintInfo(entry.mint);
      } catch (err) {
        console.error(`[watchdog] ${entry.symbol}: Solana RPC read failed: ${(err as Error).message}`);
      }
      const brief = renderBrief(parity, snap, mintInfo, null);
      mkdirSync(BRIEFS_DIR, { recursive: true });
      const fname = `${new Date().toISOString().slice(0, 10)}-${entry.symbol.toLowerCase()}-dislocation.md`;
      briefPath = join(BRIEFS_DIR, fname);
      writeFileSync(briefPath, brief);
      console.log(`[watchdog] BRIEF written: ${briefPath}`);
      await sendTelegram(
        `🚨 *${entry.symbol} dislocated ${parity.worstBps >= 0 ? "+" : ""}${parity.worstBps.toFixed(1)} bps* ` +
          `(${parity.verdict}) vs CoinGecko reference $${parity.referencePriceUsd?.toFixed(4) ?? "n/a"}. ` +
          `Cheapest venue: ${parity.cheapestPool?.pool.name ?? "n/a"}. Brief: ${fname}`,
      ).catch((e) => console.error(`[watchdog] telegram failed: ${(e as Error).message}`));
    }
    if (event === "clear") {
      console.log(`[watchdog] ${entry.symbol}: dislocation back inside re-arm band — alert cleared.`);
    }
    console.log(`[watchdog] ${summarize(parity)} [${event}]`);
    outcomes.push({ entry, snapshot: snap, parity, alertEvent: event, briefPath });
  }

  writeBoard(outcomes.map((o) => boardRow(o.parity, o.snapshot.volume24hUsd)));
  saveAlertState(alerts);
  return outcomes;
}

/** The daemon: poll forever until killed. */
export async function runWatchdog(): Promise<never> {
  const minutes = Number(process.env.WATCH_INTERVAL_MINUTES ?? 5);
  const cg = new CoinGeckoClient();
  const sol = new SolanaReader();
  console.log(`[watchdog] StockPeg watchdog starting — mode: ${cg.modeLabel}, interval: ${minutes} min`);
  const alerts = loadAlertState();
  for (;;) {
    try {
      await scanWatchlist({ cg, sol, alerts });
    } catch (err) {
      console.error(`[watchdog] poll failed: ${(err as Error).message}`);
    }
    await sleep(minutes * 60_000);
  }
}
