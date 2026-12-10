/**
 * Jupiter quotes — the execution leg of the Blink.
 *
 * StockPeg uses the Jupiter Swap API v1 (https://api.jup.ag), no API key.
 * NOTE (verified 8 Dec 2026): the legacy host quote-api.jup.ag returns an
 * empty reply from this VM's egress network, while api.jup.ag works fine —
 * so v1 on api.jup.ag is the only Jupiter host this code uses.
 *
 * Flow for the Blink (Solana Action):
 *   1. GET /api/actions/arb/:mint  → metadata + the trade the agent suggests
 *      (buy the token with USDC when it trades at a discount, sell it for
 *      USDC when it trades at a premium).
 *   2. POST /api/actions/arb/:mint { account, amount, direction }
 *      → GET /swap/v1/quote → POST /swap/v1/swap (with the user's wallet
 *      as userPublicKey) → returns the base64 transaction for the wallet
 *      to sign. StockPeg never holds keys and never signs.
 */

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const SOL_MINT = "So11111111111111111111111111111111111111112";

const JUP_BASE = "https://api.jup.ag/swap/v1";

export interface JupiterQuote {
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  otherAmountThreshold: string;
  slippageBps: number;
  priceImpactPct: string;
  routePlan: unknown[];
  raw: unknown;
}

export type TradeDirection = "buy" | "sell";

export async function getQuote(
  inputMint: string,
  outputMint: string,
  amount: number | string,
  slippageBps = 50,
): Promise<JupiterQuote> {
  const url =
    `${JUP_BASE}/quote?inputMint=${inputMint}&outputMint=${outputMint}` +
    `&amount=${amount}&slippageBps=${slippageBps}`;
  const res = await fetch(url, {
    headers: { accept: "application/json" },
    // Fail fast: the VM egress network has been observed to hang some
    // Jupiter calls indefinitely (see buildSwapTransaction note).
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Jupiter quote HTTP ${res.status} for ${url}`);
  const data: any = await res.json();
  return {
    inputMint: data.inputMint,
    outputMint: data.outputMint,
    inAmount: String(data.inAmount),
    outAmount: String(data.outAmount),
    otherAmountThreshold: String(data.otherAmountThreshold),
    slippageBps: data.slippageBps,
    priceImpactPct: String(data.priceImpactPct ?? "0"),
    routePlan: data.routePlan ?? [],
    raw: data,
  };
}

/**
 * Build an unsigned swap transaction for `userPublicKey` to sign in-wallet.
 * Returns the base64 transaction exactly as Jupiter returns it.
 *
 * NOTE (verified 8 Dec 2026): POST /swap/v1/swap is FLAKY from this VM's
 * egress network — it hung twice (zero bytes in 30 s via curl; a 300 s
 * undici headers timeout via node fetch), then succeeded on a later attempt
 * in 3.8 s with a real transaction. GET /swap/v1/quote works reliably.
 * The 20 s AbortSignal timeout below keeps a hung POST from blocking the
 * Blink for five minutes; callers should treat a timeout as "retry", and
 * the demo should still re-verify the POST from the demo network.
 * The code follows Jupiter's documented Swap API v1 request shape.
 */
export async function buildSwapTransaction(
  quote: JupiterQuote,
  userPublicKey: string,
  opts?: { wrapAndUnwrapSol?: boolean; dynamicComputeUnitLimit?: boolean },
): Promise<{ swapTransaction: string; lastValidBlockHeight: number }> {
  const res = await fetch(`${JUP_BASE}/swap`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    signal: AbortSignal.timeout(20_000),
    body: JSON.stringify({
      quoteResponse: quote.raw,
      userPublicKey,
      wrapAndUnwrapSol: opts?.wrapAndUnwrapSol ?? true,
      dynamicComputeUnitLimit: opts?.dynamicComputeUnitLimit ?? true,
      prioritizationFeeLamports: "auto",
    }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Jupiter swap HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  const data: any = await res.json();
  return {
    swapTransaction: data.swapTransaction,
    lastValidBlockHeight: data.lastValidBlockHeight,
  };
}

/**
 * Suggested trade for a dislocated token, given its worst-pool dislocation.
 *   discount (bps < 0) → BUY the token with USDC (cheap venue).
 *   premium  (bps > 0) → SELL the token for USDC (rich venue).
 * `amount` is in the input token's smallest units (USDC = 6 decimals).
 */
export function suggestedTrade(
  worstBps: number,
  tokenMint: string,
): { direction: TradeDirection; inputMint: string; outputMint: string; label: string } {
  if (worstBps < 0) {
    return {
      direction: "buy",
      inputMint: USDC_MINT,
      outputMint: tokenMint,
      label: "Buy at a discount",
    };
  }
  return {
    direction: "sell",
    inputMint: tokenMint,
    outputMint: USDC_MINT,
    label: "Sell at a premium",
  };
}

/**
 * Convert a USD-denominated trade size into the input token's smallest
 * units, using the live reference price. Buy: USDC has 6 decimals.
 * Sell: token units = usd / price × 10^decimals.
 */
export function usdToInputAmount(
  direction: TradeDirection,
  usdAmount: number,
  referencePriceUsd: number,
  tokenDecimals: number,
): number {
  if (direction === "buy") return Math.floor(usdAmount * 1_000_000);
  return Math.floor((usdAmount / referencePriceUsd) * 10 ** tokenDecimals);
}

/** Human-readable token amount: raw smallest units → decimal string. */
export function formatUnits(rawAmount: string | number, decimals: number): string {
  const v = Number(rawAmount) / 10 ** decimals;
  return v.toLocaleString("en-US", { maximumFractionDigits: 6 });
}
