/**
 * StockPeg server — dashboard + REST API + Solana Actions (Blinks).
 *
 * Routes:
 *   GET  /                        → parity board dashboard (static, public/)
 *   GET  /api/watchlist           → watchlist + latest board (live refresh if stale)
 *   GET  /api/briefs              → list of briefs
 *   GET  /api/briefs/:file        → one brief (markdown)
 *   GET  /api/scan/:mint          → live parity scan for one mint
 *   GET  /actions.json            → Solana Actions registry (Blinks discovery)
 *   GET  /api/actions/arb/:mint   → Action metadata (GET) for the arb Blink
 *   POST /api/actions/arb/:mint   → build a Jupiter swap tx for the user's wallet
 *
 * Solana Actions spec: every /api/actions/* response carries
 *   X-Action-Version: 1
 *   X-Blockchain-Ids: solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp
 * plus Blink CORS headers. The chain id above is Solana mainnet-beta.
 */

import express, { type Request, type Response } from "express";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CoinGeckoClient } from "./coingecko.js";
import { SolanaReader } from "./solana.js";
import { DEFAULT_THRESHOLD_BPS, scoreParity } from "./parity.js";
import {
  buildSwapTransaction,
  formatUnits,
  getQuote,
  suggestedTrade,
  usdToInputAmount,
  USDC_MINT,
} from "./jupiter.js";
import {
  BOARD_FILE,
  BRIEFS_DIR,
  ROOT,
  listBriefs,
  loadWatchlist,
  scanWatchlist,
  type BoardRow,
} from "./watchdog.js";

const SOLANA_CHAIN_ID = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const PORT = Number(process.env.PORT ?? 3000);
const BOARD_STALE_MS = 5 * 60_000;

const app = express();
app.use(express.json());
app.use(express.static(join(ROOT, "public")));

const cg = new CoinGeckoClient();
const sol = new SolanaReader();

/** Blink CORS + Action headers on every Actions route. */
function actionHeaders(res: Response): void {
  res.setHeader("X-Action-Version", "1");
  res.setHeader("X-Blockchain-Ids", SOLANA_CHAIN_ID);
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Expose-Headers", "X-Action-Version, X-Blockchain-Ids");
}
app.options("/api/actions/*splat", (_req, res) => {
  actionHeaders(res);
  res.sendStatus(204);
});
app.use("/api/actions", (_req, res, next) => {
  actionHeaders(res);
  next();
});

function readBoard(): { updatedAt: string; rows: BoardRow[] } | null {
  try {
    if (!existsSync(BOARD_FILE)) return null;
    return JSON.parse(readFileSync(BOARD_FILE, "utf-8"));
  } catch {
    return null;
  }
}

app.get("/api/watchlist", async (_req, res) => {
  const watchlist = loadWatchlist();
  let board = readBoard();
  if (!board || Date.now() - new Date(board.updatedAt).getTime() > BOARD_STALE_MS) {
    try {
      await scanWatchlist({ cg, sol, writeBriefs: false });
      board = readBoard();
    } catch (err) {
      console.error(`[server] background refresh failed: ${(err as Error).message}`);
    }
  }
  res.json({
    mode: cg.modeLabel,
    updatedAt: board?.updatedAt ?? null,
    watchlist,
    rows: board?.rows ?? [],
  });
});

app.get("/api/briefs", (_req, res) => {
  res.json({ briefs: listBriefs() });
});

app.get(["/api/briefs/:file", "/api/briefs/samples/:file"], (req, res) => {
  const file = String(req.params.file).replace(/[^A-Za-z0-9._-]/g, "");
  const inSamples = req.path.startsWith("/api/briefs/samples/");
  const path = join(BRIEFS_DIR, inSamples ? "samples" : "", file);
  if (!file.endsWith(".md") || !existsSync(path)) {
    res.status(404).json({ error: "brief not found" });
    return;
  }
  res.type("text/markdown").send(readFileSync(path, "utf-8"));
});

app.get("/api/scan/:mint", async (req, res) => {
  const mint = req.params.mint;
  const entry = loadWatchlist().find((e) => e.mint === mint);
  try {
    const snap = await cg.getToken(mint);
    const parity = scoreParity(snap, entry?.thresholdBps ?? DEFAULT_THRESHOLD_BPS);
    let mintInfo = null;
    try {
      mintInfo = await sol.getMintInfo(mint);
    } catch {
      /* RPC is best-effort here */
    }
    res.json({ snapshot: snap, parity, mintInfo });
  } catch (err) {
    res.status(502).json({ error: `live scan failed: ${(err as Error).message}` });
  }
});

/** Solana Actions registry — how Blink clients discover this server. */
app.get("/actions.json", (_req, res) => {
  res.json({
    rules: [
      {
        pathPattern: "/api/actions/arb/**",
        apiChains: [{ id: SOLANA_CHAIN_ID, name: "Solana" }],
      },
    ],
  });
});

/** Action metadata (GET): what the Blink shows before the user connects. */
app.get("/api/actions/arb/:mint", async (req, res) => {
  const mint = req.params.mint;
  const entry = loadWatchlist().find((e) => e.mint === mint);
  try {
    const snap = await cg.getToken(mint);
    const parity = scoreParity(snap, entry?.thresholdBps ?? DEFAULT_THRESHOLD_BPS);
    const trade = suggestedTrade(parity.worstBps, mint);
    const sign = parity.worstBps >= 0 ? "+" : "";
    const base = `${req.protocol}://${req.get("host")}`;
    res.json({
      type: "action",
      icon: snap.pools[0]
        ? `https://www.geckoterminal.com/solana/tokens/${mint}`
        : `${base}/icon.png`,
      title: `StockPeg: ${snap.symbol} is ${sign}${parity.worstBps.toFixed(1)} bps ${parity.worstBps < 0 ? "cheap" : "rich"}`,
      description:
        `${snap.name} trades ${sign}${parity.worstBps.toFixed(1)} bps vs the CoinGecko reference ` +
        `price of $${parity.referencePriceUsd?.toFixed(4) ?? "n/a"}. ` +
        `${trade.label} via Jupiter — the Action builds the swap for your wallet to sign. ` +
        `Data by CoinGecko API. Not financial advice.`,
      label: trade.label,
      links: {
        actions: [
          {
            label: `${trade.label} — $10`,
            href: `/api/actions/arb/${mint}?amount=10&direction=${trade.direction}`,
            parameters: [
              {
                name: "amount",
                label: "Amount in USD (10 = $10 of the trade)",
                required: false,
              },
            ],
          },
          {
            label: `${trade.label} — $50`,
            href: `/api/actions/arb/${mint}?amount=50&direction=${trade.direction}`,
          },
          {
            label: `${trade.label} — $100`,
            href: `/api/actions/arb/${mint}?amount=100&direction=${trade.direction}`,
          },
        ],
      },
    });
  } catch (err) {
    res.status(502).json({ error: `cannot build action: ${(err as Error).message}` });
  }
});

/** Action execution (POST): build the Jupiter swap tx for the user's wallet.
 * `amount` is USD (10 = $10 of the trade); it is converted to the input
 * token's smallest units with the live CoinGecko reference price. */
app.post("/api/actions/arb/:mint", async (req, res) => {
  const mint = req.params.mint;
  const account = req.body?.account as string | undefined;
  const amountUsd = Number(req.query.amount ?? req.body?.amount ?? 10);
  const direction = (req.query.direction ?? req.body?.direction ?? "buy") as "buy" | "sell";
  if (!account || typeof account !== "string" || account.length < 32) {
    res.status(400).json({ error: "missing or invalid `account` (connected wallet address)" });
    return;
  }
  if (!Number.isFinite(amountUsd) || amountUsd <= 0) {
    res.status(400).json({ error: "invalid `amount` (USD)" });
    return;
  }
  try {
    const snap = await cg.getToken(mint);
    const refPrice = snap.priceUsd;
    if (!refPrice) throw new Error("no CoinGecko reference price for this mint");
    const inputMint = direction === "buy" ? USDC_MINT : mint;
    const outputMint = direction === "buy" ? mint : USDC_MINT;
    const inAmount = usdToInputAmount(direction, amountUsd, refPrice, snap.decimals);
    const quote = await getQuote(inputMint, outputMint, inAmount, 50);
    const { swapTransaction } = await buildSwapTransaction(quote, account);
    res.json({
      transaction: swapTransaction,
      message: `StockPeg: ${direction === "buy" ? "buy" : "sell"} $${amountUsd} of ${snap.symbol} via Jupiter — quoted ${formatUnits(quote.outAmount, direction === "buy" ? snap.decimals : 6)} ${direction === "buy" ? snap.symbol : "USDC"} out (impact ${quote.priceImpactPct}%). Data by CoinGecko API.`,
    });
  } catch (err) {
    res.status(502).json({ error: `swap build failed: ${(err as Error).message}` });
  }
});

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, mode: cg.modeLabel, rpc: sol.rpcUrl, time: new Date().toISOString() });
});

app.listen(PORT, () => {
  console.log(`[server] StockPeg listening on http://localhost:${PORT} — mode: ${cg.modeLabel}`);
  console.log(`[server] Dashboard: http://localhost:${PORT}/`);
  console.log(`[server] Actions registry: http://localhost:${PORT}/actions.json`);
});
