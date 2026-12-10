# StockPeg — the tokenized-stocks parity agent

> **Built during the Long Tail — CoinGecko API Hackathon on Solana (AI Agents track), 8–15 Dec 2026.**
> One project, one track. All code in this repo was written fresh during the hackathon window.

Tokenized stocks (xStocks like AAPLx, TSLAx, NVDAx, SPYx) trade 24/7 on Solana DEXs — but the
stock market they track does not. Nights, weekends, and thin liquidity leave the on-chain price
drifting away from the price the share *should* have. **StockPeg watches that drift.**

It is a parity agent: it continuously compares each tokenized stock's DEX pool prices against
the CoinGecko reference price for the same token, scores the dislocation in basis points, and
when a token crosses its threshold it writes a **grounded brief** (every number cites its source)
and exposes a **Solana Blink (Action)** with a live Jupiter swap quote — so you can buy the
discount (or sell the premium) in one click.

## Demo

Watch the 2:45 demo video: [StockPeg demo on YouTube](https://www.youtube.com/watch?v=elC4woCYm6k) — the parity board,
a live CLI scan, a grounded brief, and the Solana Blink, narrated end to end.

![Parity board — 9 tokenized stocks ranked by dislocation](demo/board.png)

![Token detail — pools, on-chain facts, and the Solana Blink](demo/detail.png)

![Grounded brief — every number cites its source](demo/brief.png)

## Why this is different

Most Solana token agents in this space are **risk scanners**: rug checks, honeypot detectors,
new-pool scouts, token due-diligence memos. StockPeg is deliberately **not** one of those. It
says nothing about whether a token is safe — it answers one question only: *is this tokenized
stock trading at the right price, right now?* That is a pricing problem, not a safety problem,
and it is the question the hackathon theme ("From Bitcoin to tokenized stocks") actually asks.

## How CoinGecko API is used (core to the product)

CoinGecko data *drives* every decision StockPeg makes — without it there is no reference price
and no parity score. Every number on the dashboard and in every brief comes from these calls:

| Endpoint | What it provides | Used in |
|---|---|---|
| `GET /onchain/networks/solana/tokens/{mint}?include=top_pools` | Reference price (`price_usd`, aggregated), FDV, market cap, 24h volume, top pools with per-pool price + reserve | `src/coingecko.ts` → `getToken()` — the parity input |
| `GET /onchain/networks/solana/tokens/{mint}/info` | GT Score, holders, mint/freeze flags, description | `getTokenInfo()` — brief context |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/hour` | Hourly candles for the deepest pool | `getPoolOhlcv()` — drawdown/history |
| `GET /onchain/simple/networks/solana/token_price/{addresses}` (demo/pro) or `GET /networks/solana/tokens/multi/{addresses}` (keyless) | Batch prices for the whole watchlist in one call | `getTokenPrices()` — watchdog polling |
| `GET /onchain/networks/solana/tokens/{mint}/top_holders` | Top holders | **Pro plan only** — otherwise Solana RPC `getTokenLargestAccounts` is the fallback (`src/solana.ts`) |
| `GET /onchain/search/pools?query=…` | Verify a mint actually has CoinGecko Onchain data before it enters the watchlist | watchlist verification (8 Dec 2026) |

**Modes** (env `COINGECKO_PLAN`, default `keyless`):

- `keyless` — public GeckoTerminal API (`api.geckoterminal.com`), same JSON shapes, no key.
  A judge can run the whole demo with **no API key at all**.
- `demo` — `api.coingecko.com` + `x-cg-demo-api-key` header.
- `pro` — `pro-api.coingecko.com` + `x-cg-pro-api-key` header (unlocks `/top_holders`).

Rate limits are respected: a per-plan pacer (Demo ≈ 30 calls/min), a TTL cache, and
exponential backoff on 429/5xx. The watchdog polls the 9-token watchlist every 5 minutes
by default — about 9 calls per cycle, far under the Demo limit.

## How Solana is used

- **Read-only RPC** (`@solana/web3.js`, public `api.mainnet-beta.solana.com`): mint account
  facts (decimals, supply, mint/freeze authority) and largest token accounts for every brief.
  No private keys anywhere; nothing is ever signed by the server.
- **Solana Actions / Blinks**: `GET /actions.json` + `GET/POST /api/actions/arb/:mint`
  (spec-compliant: `X-Action-Version: 1`, `X-Blockchain-Ids: solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`,
  Blink CORS headers). The POST handler builds a real Jupiter swap transaction for the
  *user's* connected wallet to sign — StockPeg never holds keys.
- **Jupiter Swap API v1** (`api.jup.ag`, no key) for the quote behind each Blink.
  Note: the legacy host `quote-api.jup.ag` returns an empty reply from some networks;
  `api.jup.ag` works — that is why this code uses v1 only.

## Parity method

- **Primary mode — `reference`:** each pool's price vs the CoinGecko aggregated reference
  price for the same token. Dislocation = (pool − ref) / ref, in basis points.
- **Fallback — `pool-vs-pool`:** if no reference price exists, deepest pool vs second-deepest pool.
- **Single-pool** tokens report honestly that no comparison is available.
- Pools with **< $5,000 reserve are excluded** from scoring (thin pools print noise).
- **Verdict bands:** OK < 50 bps · WATCH 50–150 bps · ALERT ≥ per-token threshold
  (default 100 bps = 1.0%, configurable in `config/watchlist.json`).
- **Hysteresis:** an alert fires on crossing above the threshold and only re-arms below
  threshold × 0.6, so a token hovering at the line does not spam briefs.
- Dislocation usually widens when the underlying stock market is closed (nights/weekends)
  and narrows when it reopens — briefs say so explicitly.

## Quick start (no key needed)

```bash
npm install
npm test          # unit tests for the parity math + hysteresis
npm run build     # tsc — must pass
npm run dev       # dashboard at http://localhost:3000
```

Then in another terminal:

```bash
npm run cli -- scan XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp   # live AAPLx scan
npm run cli -- board                                            # ranked parity board
npm run cli -- brief XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp  # write a grounded brief
npm run watch                                                   # watchdog daemon (5-min polls)
```

With a CoinGecko key:

```bash
cp .env.example .env   # set COINGECKO_PLAN=demo (or pro) + COINGECKO_API_KEY
```

## Project layout

```
src/
  coingecko.ts   CoinGecko client (demo/pro/keyless, pacing, cache, retries)
  solana.ts      Solana RPC reads (mint info, largest accounts)
  parity.ts      dislocation math, verdict bands, hysteresis (unit-tested)
  jupiter.ts     Jupiter Swap API v1 quotes + swap-tx builder for the Blink
  watchdog.ts    autonomous loop: poll → score → brief → Telegram (opt-in)
  server.ts      Express: dashboard, REST API, Solana Actions
  cli.ts         scan / brief / board / watch
  ../public/     dashboard (static HTML + vanilla JS, no build step)
config/watchlist.json   9 verified xStocks mints (all checked live 8 Dec 2026)
tests/parity.test.ts    npm test
briefs/samples/         real briefs generated from live data
DEMO.md                 ≤3-minute demo video script
```

## API

| Route | What it does |
|---|---|
| `GET /` | Parity board dashboard |
| `GET /api/watchlist` | Watchlist + latest board (refreshes live if stale > 5 min) |
| `GET /api/briefs` · `GET /api/briefs/:file` | List / read grounded briefs |
| `GET /api/scan/:mint` | Live parity scan for one mint |
| `GET /actions.json` | Solana Actions registry |
| `GET /api/actions/arb/:mint` | Blink metadata (suggested buy/sell + amounts) |
| `POST /api/actions/arb/:mint` | Build a Jupiter swap tx for the connected wallet |

## Watchlist (verified live 8 Dec 2026)

All nine mints were verified to have CoinGecko Onchain data and at least one pool before
inclusion: AAPLx, TSLAx, NVDAx, SPYx, QQQx, MSFTx, GOOGLx, AMZNx, METAx — see
`config/watchlist.json` for mints, thresholds, and per-token notes.

## Name check (8 Dec 2026)

- **OffPeg** — taken: `offpeg.fun`, a tokenized-shares authenticity checker (domain arrival
  9 Sep 2026). Rejected to avoid confusion.
- **PegWatch** — taken, and worse: `pegwatch.fyra.fun` is a *live tokenized-stock peg-deviation
  tracker* — the same concept. Rejected.
- **StockPeg** — no live Solana/CoinGecko project found under this name. Chosen.

## Honest limitations

- The reference price is CoinGecko's *aggregated on-chain* price, not the NYSE last trade —
  StockPeg measures pool-vs-aggregate dislocation, not pool-vs-NASDAQ. A future version could
  add a TradFi reference feed; the `pool-vs-pool` fallback exists for when even the aggregate
  is unavailable.
- Off-hours prints (nights/weekends) are noisier; the briefs flag this.
- Jupiter's legacy quote host is unreachable from some networks; this code uses the v1
  `api.jup.ag` host only, verified live 8 Dec 2026.
- **Jupiter swap-tx build is flaky from this VM's egress network.** `GET /swap/v1/quote`
  works reliably (every brief carries a live quote), but `POST /swap/v1/swap` hung twice
  on 8 Dec 2026 (zero bytes in 30 s via curl; 300 s headers timeout via node fetch)
  and then succeeded on a later attempt in 3.8 s, returning a real unsigned transaction
  for a $10 AAPLx sell (quoted $9.992235 USDC out). The Action POST has a 20 s timeout
  so a hung attempt fails fast and can be retried; re-verify from the demo network
  before recording the Blink shot.
- Keyless mode paces calls at 3 s apart and retries 429s with backoff: the public
  GeckoTerminal endpoint is shared, and a 429 was observed once during a 9-token
  board refresh (8 Dec 2026) before the slower pacing was added. With a Demo/Pro key
  the same code runs faster and more reliably — that is what the key is for.

## License

MIT — see `LICENSE`. Data by CoinGecko API.
