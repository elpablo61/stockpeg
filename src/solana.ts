/**
 * Solana RPC reads — read-only, no private keys, no signing.
 *
 * Used for the on-chain leg StockPeg cannot get from CoinGecko on a free
 * plan: mint account facts (decimals, supply, authorities) and the largest
 * token accounts (the fallback for CoinGecko's Analyst-only /top_holders).
 *
 * Default endpoint is the public mainnet RPC; override with SOLANA_RPC_URL
 * (e.g. https://solana-rpc.publicnode.com).
 */

import { Connection, PublicKey } from "@solana/web3.js";

export interface MintInfo {
  mint: string;
  decimals: number;
  supply: string;
  /** Human-readable supply (supply / 10^decimals). */
  supplyUi: number | null;
  mintAuthority: string | null;
  freezeAuthority: string | null;
  /** Token-2022 extensions present (e.g. permanentDelegate) — informational. */
  extensions: string[];
  sourceUrl: string;
}

export interface LargestAccount {
  address: string;
  amount: string;
  uiAmount: number | null;
  /** Share of total supply, when supply is known. */
  percent: number | null;
}

export class SolanaReader {
  private readonly conn: Connection;
  readonly rpcUrl: string;

  constructor(rpcUrl?: string) {
    this.rpcUrl = rpcUrl ?? process.env.SOLANA_RPC_URL ?? "https://api.mainnet-beta.solana.com";
    this.conn = new Connection(this.rpcUrl, "confirmed");
  }

  async getMintInfo(mint: string): Promise<MintInfo> {
    const pk = new PublicKey(mint);
    const [supply, parsed] = await Promise.all([
      this.conn.getTokenSupply(pk),
      this.conn.getParsedAccountInfo(pk),
    ]);
    const info = (parsed.value?.data as any)?.parsed?.info ?? {};
    const extensions: string[] = (info.extensions ?? []).map((e: any) => e.extension);
    return {
      mint,
      decimals: supply.value.decimals,
      supply: supply.value.amount,
      supplyUi: supply.value.uiAmount ?? null,
      mintAuthority: info.mintAuthority ?? null,
      freezeAuthority: info.freezeAuthority ?? null,
      extensions,
      sourceUrl: `https://solscan.io/token/${mint}`,
    };
  }

  async getLargestAccounts(mint: string, limit = 10): Promise<LargestAccount[]> {
    const pk = new PublicKey(mint);
    const [largest, supply] = await Promise.all([
      this.conn.getTokenLargestAccounts(pk),
      this.conn.getTokenSupply(pk),
    ]);
    const total = Number(supply.value.amount);
    return largest.value.slice(0, limit).map((a) => ({
      address: a.address.toBase58(),
      amount: a.amount,
      uiAmount: a.uiAmount ?? null,
      percent: total > 0 ? (Number(a.amount) / total) * 100 : null,
    }));
  }
}
