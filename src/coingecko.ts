/**
 * CoinGecko client — the data heart of StockPeg.
 *
 * Three modes, picked by env:
 *   COINGECKO_PLAN=keyless (default) → public GeckoTerminal API, no key.
 *     Same JSON shapes as the CoinGecko Onchain API, low rate limit.
 *   COINGECKO_PLAN=demo → https://api.coingecko.com/api/v3 + x-cg-demo-api-key
 *   COINGECKO_PLAN=pro  → https://pro-api.coingecko.com/api/v3 + x-cg-pro-api-key
 *
 * Endpoints used (all verified live 8 Dec 2026). Paths are shown as on
 * api.coingecko.com; the keyless GeckoTerminal host uses the SAME paths
 * WITHOUT the `/onchain` prefix — see `onchain()` below.
 *   GET /onchain/networks/solana/tokens/{mint}?include=top_pools
 *   GET /onchain/networks/solana/tokens/{mint}/info
 *   GET /onchain/networks/solana/pools/{pool}/ohlcv/{timeframe}
 *   GET /onchain/simple/networks/solana/token_price/{addresses} (demo/pro)
 *       keyless equivalent: GET /networks/solana/tokens/multi/{addresses}
 *   GET /onchain/search/pools?query=… (demo/pro)
 *       keyless equivalent: GET /search/pools?query=…
 *   GET /onchain/networks/solana/tokens/{mint}/top_holders — Analyst+ ONLY.
 *     Used only when COINGECKO_PLAN=pro; otherwise Solana RPC
 *     getTokenLargestAccounts is the fallback (see solana.ts).
 *
 * Rate-limit pacing: Demo plan ≈ 30 calls/min, keyless is lower, so every
 * request passes through a pacer (min interval between calls) plus a small
 * TTL cache. 429 / 5xx responses are retried with exponential backoff.
 */

export type CoinGeckoPlan = "demo" | "pro" | "keyless";

export interface PoolQuote {
  address: string;
  name: string;
  dex: string;
  priceUsd: number | null;
  reserveUsd: number;
  volume24hUsd: number;
  priceChange24hPct: number | null;
  url: string;
  /**
   * True when the tracked token is the QUOTE leg of this pool (e.g. another
   * token's pool priced in our token). base_token_price_usd is then the
   * other token's price, so priceUsd is null and the pool is excluded
   * from scoring rather than scored on a wrong number.
   */
  notBaseToken?: boolean;
}

export interface TokenSnapshot {
  mint: string;
  name: string;
  symbol: string;
  decimals: number;
  /** CoinGecko aggregated reference price (across all pools). */
  priceUsd: number | null;
  fdvUsd: number | null;
  marketCapUsd: number | null;
  volume24hUsd: number | null;
  priceChange24hPct: number | null;
  coingeckoCoinId: string | null;
  pools: PoolQuote[];
  fetchedAt: string;
  /** Where every number came from — shown in briefs and the dashboard. */
  sourceUrl: string;
}

export interface TokenInfo {
  mint: string;
  name: string;
  symbol: string;
  decimals: number;
  description: string | null;
  imageUrl: string | null;
  websites: string[];
  gtScore: number | null;
  holders: number | null;
  mintAuthority: string | null;
  freezeAuthority: string | null;
  sourceUrl: string;
}

export interface OhlcvCandle {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volumeUsd: number;
}

const KEYLESS_BASE = "https://api.geckoterminal.com/api/v2";
const DEMO_BASE = "https://api.coingecko.com/api/v3";
const PRO_BASE = "https://pro-api.coingecko.com/api/v3";

function planFromEnv(): CoinGeckoPlan {
  const p = (process.env.COINGECKO_PLAN ?? "keyless").toLowerCase();
  if (p === "demo" || p === "pro") return p;
  return "keyless";
}

/** Minimal interval between API calls per plan (ms). Demo ≈ 30/min. */
const MIN_INTERVAL_MS: Record<CoinGeckoPlan, number> = {
  demo: 2100,
  pro: 500,
  // Keyless shares a low limit and often sits behind a shared egress IP,
  // so pace it slower than the nominal limit.
  keyless: 3000,
};

const CACHE_TTL_MS: Record<string, number> = {
  token: 60_000,
  info: 10 * 60_000,
  ohlcv: 5 * 60_000,
  prices: 60_000,
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class CoinGeckoClient {
  readonly plan: CoinGeckoPlan;
  private readonly apiKey: string | undefined;
  private base: string;
  private lastCallAt = 0;
  private cache = new Map<string, { at: number; data: unknown }>();

  constructor(opts?: { plan?: CoinGeckoPlan; apiKey?: string }) {
    this.plan = opts?.plan ?? planFromEnv();
    this.apiKey = opts?.apiKey ?? process.env.COINGECKO_API_KEY;
    this.base =
      this.plan === "demo" ? DEMO_BASE : this.plan === "pro" ? PRO_BASE : KEYLESS_BASE;
    if (this.plan !== "keyless" && !this.apiKey) {
      console.warn(
        `[coingecko] COINGECKO_PLAN=${this.plan} but no COINGECKO_API_KEY set — falling back to keyless mode.`,
      );
      this.plan = "keyless";
      this.base = KEYLESS_BASE;
    }
  }

  get modeLabel(): string {
    return this.plan === "keyless"
      ? "keyless (GeckoTerminal, no key)"
      : `${this.plan} plan (${this.plan === "demo" ? "api.coingecko.com" : "pro-api.coingecko.com"})`;
  }

  /**
   * Path helper. CoinGecko's own API nests Onchain under `/onchain/...`;
   * GeckoTerminal (keyless mode) uses the same resource paths WITHOUT the
   * `/onchain` prefix. Callers pass the unprefixed resource path.
   */
  private onchain(path: string): string {
    return this.plan === "keyless" ? path : `/onchain${path}`;
  }

  private async pacedFetch(path: string, cacheKey: string, ttlMs: number): Promise<any> {
    const cached = this.cache.get(cacheKey);
    if (cached && Date.now() - cached.at < ttlMs) return cached.data;

    // Rate-limit pacing: never fire faster than the plan allows.
    const wait = MIN_INTERVAL_MS[this.plan] - (Date.now() - this.lastCallAt);
    if (wait > 0) await sleep(wait);

    const headers: Record<string, string> = { accept: "application/json" };
    if (this.plan === "demo") headers["x-cg-demo-api-key"] = this.apiKey!;
    if (this.plan === "pro") headers["x-cg-pro-api-key"] = this.apiKey!;

    let lastErr: Error | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        this.lastCallAt = Date.now();
        const res = await fetch(this.base + path, { headers });
        if (res.status === 429 || res.status >= 500) {
          const retryAfter = Number(res.headers.get("retry-after") ?? 0) * 1000;
          await sleep(Math.max(retryAfter, 2000 * 2 ** attempt));
          lastErr = new Error(`CoinGecko HTTP ${res.status} on ${path}`);
          continue;
        }
        if (!res.ok) throw new Error(`CoinGecko HTTP ${res.status} on ${path}`);
        const data = await res.json();
        this.cache.set(cacheKey, { at: Date.now(), data });
        return data;
      } catch (err) {
        lastErr = err as Error;
        await sleep(1000 * 2 ** attempt);
      }
    }
    throw lastErr ?? new Error(`CoinGecko request failed: ${path}`);
  }

  /** Token + top pools. The reference price is `price_usd` (aggregated). */
  async getToken(mint: string): Promise<TokenSnapshot> {
    const path = this.onchain(`/networks/solana/tokens/${mint}?include=top_pools`);
    const data = await this.pacedFetch(path, `token:${mint}`, CACHE_TTL_MS.token);
    const a = data?.data?.attributes ?? {};
    const pools: PoolQuote[] = (data?.included ?? [])
      .filter((p: any) => p?.type === "pool")
      .map((p: any) => {
        const pa = p.attributes ?? {};
        // CRITICAL: only pools where OUR token is the BASE token carry its
        // price in base_token_price_usd. In pools where the token is the
        // quote leg (e.g. "XMAS / AMZNx"), base_token_price_usd is the OTHER
        // token's price — scoring it would fabricate a ±100% dislocation.
        const baseTokenId = p.relationships?.base_token?.data?.id ?? "";
        const isBase = baseTokenId === `solana_${mint}`;
        return {
          address: pa.address as string,
          name: pa.name as string,
          dex: p.relationships?.dex?.data?.id ?? "unknown",
          priceUsd: isBase && pa.base_token_price_usd ? Number(pa.base_token_price_usd) : null,
          reserveUsd: Number(pa.reserve_in_usd ?? 0),
          volume24hUsd: Number(pa.volume_usd?.h24 ?? 0),
          priceChange24hPct: pa.price_change_percentage?.h24
            ? Number(pa.price_change_percentage.h24)
            : null,
          url: `https://www.geckoterminal.com/solana/pools/${pa.address}`,
          notBaseToken: !isBase,
        } satisfies PoolQuote;
      });
    return {
      mint,
      name: a.name ?? "unknown",
      symbol: a.symbol ?? "unknown",
      decimals: Number(a.decimals ?? 0),
      priceUsd: a.price_usd ? Number(a.price_usd) : null,
      fdvUsd: a.fdv_usd ? Number(a.fdv_usd) : null,
      marketCapUsd: a.market_cap_usd ? Number(a.market_cap_usd) : null,
      volume24hUsd: a.volume_usd?.h24 ? Number(a.volume_usd.h24) : null,
      priceChange24hPct: a.price_change_percentage?.h24
        ? Number(a.price_change_percentage.h24)
        : null,
      coingeckoCoinId: a.coingecko_coin_id ?? null,
      pools,
      fetchedAt: new Date().toISOString(),
      sourceUrl:
        this.plan === "keyless"
          ? `https://www.geckoterminal.com/solana/tokens/${mint}`
          : `https://www.coingecko.com/en/coins/${a.coingecko_coin_id ?? mint}`,
    };
  }

  /** Token metadata: GT Score, holders, mint/freeze flags. */
  async getTokenInfo(mint: string): Promise<TokenInfo> {
    const path = this.onchain(`/networks/solana/tokens/${mint}/info`);
    const data = await this.pacedFetch(path, `info:${mint}`, CACHE_TTL_MS.info);
    const a = data?.data?.attributes ?? {};
    return {
      mint,
      name: a.name ?? "unknown",
      symbol: a.symbol ?? "unknown",
      decimals: Number(a.decimals ?? 0),
      description: a.description?.en ?? null,
      imageUrl: a.image_url ?? null,
      websites: (a.websites ?? []).map((w: any) => w.url ?? w).filter(Boolean),
      gtScore: a.gt_score != null ? Number(a.gt_score) : null,
      holders: a.holders != null ? Number(a.holders) : null,
      mintAuthority: a.mint_authority ?? null,
      freezeAuthority: a.freeze_authority ?? null,
      sourceUrl: `https://www.geckoterminal.com/solana/tokens/${mint}`,
    };
  }

  /** Hourly OHLCV for a pool (default last 24 candles). */
  async getPoolOhlcv(
    pool: string,
    opts?: { timeframe?: "minute" | "hour" | "day"; aggregate?: number; limit?: number },
  ): Promise<OhlcvCandle[]> {
    const tf = opts?.timeframe ?? "hour";
    const agg = opts?.aggregate ?? 1;
    const limit = opts?.limit ?? 24;
    const path = this.onchain(`/networks/solana/pools/${pool}/ohlcv/${tf}?aggregate=${agg}&limit=${limit}`);
    const data = await this.pacedFetch(path, `ohlcv:${pool}:${tf}:${agg}:${limit}`, CACHE_TTL_MS.ohlcv);
    const list = data?.data?.attributes?.ohlcv_list ?? [];
    return list.map((c: number[]) => ({
      timestamp: c[0],
      open: c[1],
      high: c[2],
      low: c[3],
      close: c[4],
      volumeUsd: c[5],
    }));
  }

  /** Batch prices for up to 30 addresses in one call. */
  async getTokenPrices(mints: string[]): Promise<Record<string, number | null>> {
    const out: Record<string, number | null> = {};
    for (let i = 0; i < mints.length; i += 30) {
      const chunk = mints.slice(i, i + 30);
      const joined = chunk.join(",");
      const path =
        this.plan === "keyless"
          ? `/networks/solana/tokens/multi/${joined}`
          : `/onchain/simple/networks/solana/token_price/${joined}`;
      const data = await this.pacedFetch(path, `prices:${joined}`, CACHE_TTL_MS.prices);
      if (this.plan === "keyless") {
        for (const t of data?.data ?? []) {
          const a = t.attributes ?? {};
          out[a.address] = a.price_usd ? Number(a.price_usd) : null;
        }
      } else {
        const map = data?.data?.attributes?.token_prices ?? {};
        for (const [addr, price] of Object.entries(map)) {
          out[addr] = price != null ? Number(price) : null;
        }
      }
    }
    for (const m of mints) if (!(m in out)) out[m] = null;
    return out;
  }

  /**
   * Top holders — Analyst+ only. Returns null on any other plan so callers
   * fall back to Solana RPC getTokenLargestAccounts (see solana.ts).
   */
  async getTopHolders(mint: string): Promise<{ address: string; percent: number }[] | null> {
    if (this.plan !== "pro") return null;
    const path = this.onchain(`/networks/solana/tokens/${mint}/top_holders`);
    const data = await this.pacedFetch(path, `holders:${mint}`, CACHE_TTL_MS.info);
    return (data?.data ?? []).map((h: any) => ({
      address: h.attributes?.address,
      percent: Number(h.attributes?.percentage ?? 0),
    }));
  }

  /** Pool search — used to verify a mint exists on CoinGecko Onchain. */
  async searchPools(query: string): Promise<{ mint: string; pool: string; name: string }[]> {
    const path = this.onchain(`/search/pools?query=${encodeURIComponent(query)}${this.plan === "keyless" ? "&page=1" : ""}`);
    const data = await this.pacedFetch(path, `search:${query}`, CACHE_TTL_MS.token);
    const seen = new Set<string>();
    const out: { mint: string; pool: string; name: string }[] = [];
    for (const p of data?.data ?? []) {
      const mint = p.relationships?.base_token?.data?.id?.split("_")[1];
      if (!mint || seen.has(mint)) continue;
      seen.add(mint);
      out.push({ mint, pool: p.attributes?.address, name: p.attributes?.name });
    }
    return out;
  }

  clearCache(): void {
    this.cache.clear();
  }
}
