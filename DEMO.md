# StockPeg — demo video script (≤ 3 minutes)

Target length: **2:45**. One continuous screen recording, no edits except cuts between
shots. Every command below was verified to run on 8 Dec 2026 with no API key.

## Shot list

### 0:00–0:20 — The problem (dashboard open)
- **Visual:** Dashboard at `http://localhost:3000` — the parity board, 9 tokenized stocks
  ranked by dislocation.
- **Say:** "Tokenized stocks trade 24/7 on Solana, but the stock market doesn't. So the
  on-chain price drifts from the price the share should have. StockPeg watches that drift —
  it compares every DEX pool against the CoinGecko reference price for the same stock."

### 0:20–0:50 — Live scan from the CLI (terminal)
- **Command:**
  ```bash
  npm run cli -- scan XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp
  ```
- **Visual:** Real output — AAPLx reference price, each pool's price and dislocation in
  basis points, cheapest venue highlighted.
- **Say:** "No API key needed — this is the keyless CoinGecko mode. Every number here
  comes from CoinGecko Onchain, live."

### 0:50–1:20 — The parity board + token detail (dashboard)
- **Visual:** Click the worst-ranked row. Detail view shows the pool table, the reference
  leg, excluded thin pools, and the on-chain supply from Solana RPC.
- **Say:** "The board ranks all nine tracked stocks by dislocation. Clicking a row shows
  every pool, which leg the comparison uses, and the on-chain facts from Solana RPC.
  Pools under five thousand dollars of reserve are excluded — thin pools print noise."

### 1:20–1:50 — A grounded brief (terminal + file)
- **Command:**
  ```bash
  npm run cli -- brief XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp
  ```
- **Visual:** Open the generated `briefs/2026-12-08-aaplx-dislocation.md` — verdict,
  price table with source links, cheapest venue, Jupiter quote, and the 'what this is not'
  section.
- **Say:** "When a token crosses its threshold, the watchdog writes a brief. Every number
  cites its source — a brief with an uncited number is a bug. And it says plainly what it
  is not: a parity signal, not a safety verdict."

### 1:50–2:25 — The Blink (dashboard + Action JSON)
- **Visual:** In the token detail view, the Blink section: the Action URL
  `http://localhost:3000/api/actions/arb/<mint>`. Show the Action JSON in a second tab
  (`curl http://localhost:3000/api/actions/arb/<mint>` or open it in the browser):
  title with the live dislocation, "Buy at a discount" / "Sell at a premium", $10/$50/$100
  amounts.
- **Say:** "And then you can act on it. Every token has a Solana Blink — paste the Action
  URL into any Blink-compatible wallet and it builds a Jupiter swap for your wallet to
  sign. StockPeg never holds keys and never signs anything."
- **Caveat:** the Blink's POST step — building the swap transaction — is flaky from
  the build VM's egress network (hung twice, then succeeded in 3.8 s with a real
  transaction; see README "Honest limitations"). Before recording this shot, run the
  server on the demo laptop / a normal network and confirm the POST returns a
  transaction; if it hangs there, retry — and if it still fails, show the Action GET +
  the live Jupiter quote in the brief instead and say so on camera.

### 2:25–2:45 — The loop + close (terminal)
- **Command:**
  ```bash
  npm run cli -- board
  ```
- **Visual:** Ranked board in the terminal; then `npm run watch` starting the daemon.
- **Say:** "The watchdog polls every five minutes, with hysteresis so a token hovering at
  the line doesn't spam alerts. StockPeg: the tokenized-stocks parity agent — built for
  the Long Tail hackathon, CoinGecko data at its core, Solana Blinks at the edge."

## Recording checklist

- [ ] `npm install` done, `npm test` green, `npm run build` green before recording.
- [ ] Server running (`npm run dev`) — dashboard visibly live, not a screenshot.
- [ ] Terminal font large enough to read at 1080p.
- [ ] Attribution "Data by CoinGecko API" visible on the dashboard (footer) in shot 1.
- [ ] Do not show any API key on screen at any point (none is needed).
- [ ] Keep it under 3:00 — cut the board shot first if running long.

## Screenshots

`demo/` holds stills from the recording for the submission page (dashboard board,
token detail, brief). They are captured from the live server during the demo run —
not mockups.
