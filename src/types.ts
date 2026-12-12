/** Market snapshot for one token, normalized from DexScreener. */
export interface TokenMarket {
  mint: string;
  symbol: string;
  name: string;
  pairAddress: string;
  dexId: string;
  priceUsd: number;
  liquidityUsd: number;
  fdvUsd: number;
  marketCapUsd: number;
  volume: { m5: number; h1: number; h6: number; h24: number };
  priceChangePct: { m5: number; h1: number; h6: number; h24: number };
  txns: { m5: { buys: number; sells: number }; h1: { buys: number; sells: number } };
  pairAgeMinutes: number;
  socials: string[];
  boosted: boolean;
}

export interface SafetyReport {
  mint: string;
  score: number; // RugCheck raw score, lower is safer
  risks: { name: string; level: string; description?: string }[];
  dangerFlags: string[]; // risks with level "danger"
  ok: boolean;
  reason?: string;
}

export interface Quote {
  inAmount: string; // raw units
  outAmount: string; // raw units
  priceImpactPct: number;
}

export interface Position {
  mint: string;
  symbol: string;
  tokenAmountRaw: string; // raw units held
  costSol: number; // SOL spent
  entryPriceUsd: number;
  peakPriceUsd: number;
  openedAt: string;
  thesis: string;
}

export interface Trade {
  time: string;
  side: "buy" | "sell";
  mint: string;
  symbol: string;
  sol: number; // SOL out (buy) or in (sell)
  tokenAmountRaw: string;
  priceUsd: number;
  reason: string;
  pnlSol?: number;
  /** Sells only: best gain (%) seen while held, minutes held, entry price. For diagnosing exits. */
  peakPct?: number;
  heldMinutes?: number;
  entryPriceUsd?: number;
  by: "orchestrator" | "monitor" | "rules";
}

export interface PortfolioState {
  startingSol: number;
  startingUsd: number;
  startedAt: string;
  solBalance: number;
  positions: Record<string, Position>;
  trades: Trade[];
  dayStart: { date: string; equitySol: number };
}
