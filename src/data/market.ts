import type { Quote, SafetyReport, TokenMarket } from "../types.js";

/** Everything the bot needs to know about the market. Live and mock sources implement it. */
export interface MarketData {
  /** New / trending Solana tokens worth a look (unfiltered). */
  discoverCandidates(): Promise<TokenMarket[]>;
  /** Fresh market data for specific mints. Missing mints are omitted. */
  getTokens(mints: string[]): Promise<TokenMarket[]>;
  /** Contract / holder safety report. */
  safety(mint: string): Promise<SafetyReport>;
  /** Quote for spending `lamports` SOL on `mint`. */
  quoteBuy(mint: string, lamports: bigint): Promise<Quote>;
  /** Quote for selling `rawAmount` of `mint` back to SOL. */
  quoteSell(mint: string, rawAmount: bigint): Promise<Quote>;
  solPriceUsd(): Promise<number>;
}
