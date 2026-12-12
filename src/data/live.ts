import { config, SOL_MINT } from "../config.js";
import type { Quote, SafetyReport, TokenMarket } from "../types.js";
import { getJson } from "./http.js";
import type { MarketData } from "./market.js";

// --- DexScreener response shapes (only the fields we read) ---
interface DsProfile { chainId: string; tokenAddress: string }
interface DsPair {
  chainId: string;
  dexId: string;
  pairAddress: string;
  baseToken: { address: string; name: string; symbol: string };
  priceUsd?: string;
  txns?: Record<string, { buys: number; sells: number }>;
  volume?: Record<string, number>;
  priceChange?: Record<string, number>;
  liquidity?: { usd?: number };
  fdv?: number;
  marketCap?: number;
  pairCreatedAt?: number;
  info?: { socials?: { type: string; url: string }[]; websites?: { url: string }[] };
  boosts?: { active?: number };
}

// --- RugCheck ---
interface RcSummary {
  score?: number;
  risks?: { name: string; level: string; description?: string }[];
}

// --- Jupiter ---
interface JupQuote { inAmount: string; outAmount: string; priceImpactPct: string }

export class LiveMarketData implements MarketData {
  private solPriceCache = { value: 0, at: 0 };

  async discoverCandidates(): Promise<TokenMarket[]> {
    const base = config.dexscreenerBase;
    const [profiles, boosts] = await Promise.all([
      getJson<DsProfile[]>(`${base}/token-profiles/latest/v1`).catch(() => []),
      getJson<DsProfile[]>(`${base}/token-boosts/latest/v1`).catch(() => []),
    ]);
    const boosted = new Set(boosts.filter((b) => b.chainId === "solana").map((b) => b.tokenAddress));
    const mints = [
      ...new Set(
        [...boosts, ...profiles].filter((p) => p.chainId === "solana").map((p) => p.tokenAddress),
      ),
    ].slice(0, 60);
    const tokens = await this.getTokens(mints);
    return tokens.map((t) => ({ ...t, boosted: boosted.has(t.mint) }));
  }

  async getTokens(mints: string[]): Promise<TokenMarket[]> {
    const out: TokenMarket[] = [];
    for (let i = 0; i < mints.length; i += 30) {
      const batch = mints.slice(i, i + 30);
      const pairs = await getJson<DsPair[]>(
        `${config.dexscreenerBase}/tokens/v1/solana/${batch.join(",")}`,
      );
      for (const mint of batch) {
        const best = pairs
          .filter((p) => p.chainId === "solana" && p.baseToken.address === mint)
          .sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0))[0];
        if (best) out.push(toTokenMarket(best));
      }
    }
    return out;
  }

  async safety(mint: string): Promise<SafetyReport> {
    try {
      const r = await getJson<RcSummary>(`${config.rugcheckBase}/v1/tokens/${mint}/report/summary`);
      const risks = r.risks ?? [];
      const dangerFlags = risks.filter((x) => x.level === "danger").map((x) => x.name);
      const score = r.score ?? Number.POSITIVE_INFINITY;
      const ok = dangerFlags.length === 0 && score <= config.maxRugScore;
      return {
        mint,
        score,
        risks,
        dangerFlags,
        ok,
        reason: ok ? undefined : dangerFlags.length ? `danger: ${dangerFlags.join(", ")}` : `rug score ${score}`,
      };
    } catch (err) {
      // Fail closed: if we can't verify safety, we don't trade it.
      return { mint, score: Infinity, risks: [], dangerFlags: [], ok: false, reason: `safety check failed: ${String(err)}` };
    }
  }

  quoteBuy(mint: string, lamports: bigint): Promise<Quote> {
    return this.quote(SOL_MINT, mint, lamports);
  }

  quoteSell(mint: string, rawAmount: bigint): Promise<Quote> {
    return this.quote(mint, SOL_MINT, rawAmount);
  }

  private async quote(inputMint: string, outputMint: string, amount: bigint): Promise<Quote> {
    const q = await getJson<JupQuote>(
      `${config.jupiterBase}/swap/v1/quote?inputMint=${inputMint}&outputMint=${outputMint}` +
        `&amount=${amount}&slippageBps=${config.slippageBps}`,
    );
    // Jupiter's priceImpactPct is already a percentage ("0.0244" = 0.0244%).
    return { inAmount: q.inAmount, outAmount: q.outAmount, priceImpactPct: Number(q.priceImpactPct) };
  }

  async solPriceUsd(): Promise<number> {
    if (Date.now() - this.solPriceCache.at < 60_000) return this.solPriceCache.value;
    try {
      const pairs = await getJson<DsPair[]>(`${config.dexscreenerBase}/tokens/v1/solana/${SOL_MINT}`);
      const best = pairs
        .filter((p) => p.baseToken.address === SOL_MINT && p.priceUsd)
        .sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0))[0];
      const v = best ? Number(best.priceUsd) : config.solPriceUsdFallback;
      this.solPriceCache = { value: v, at: Date.now() };
      return v;
    } catch {
      return this.solPriceCache.value || config.solPriceUsdFallback;
    }
  }
}

function toTokenMarket(p: DsPair): TokenMarket {
  const tx = (k: string) => p.txns?.[k] ?? { buys: 0, sells: 0 };
  const v = (k: string) => p.volume?.[k] ?? 0;
  const c = (k: string) => p.priceChange?.[k] ?? 0;
  return {
    mint: p.baseToken.address,
    symbol: p.baseToken.symbol,
    name: p.baseToken.name,
    pairAddress: p.pairAddress,
    dexId: p.dexId,
    priceUsd: Number(p.priceUsd ?? 0),
    liquidityUsd: p.liquidity?.usd ?? 0,
    fdvUsd: p.fdv ?? 0,
    marketCapUsd: p.marketCap ?? 0,
    volume: { m5: v("m5"), h1: v("h1"), h6: v("h6"), h24: v("h24") },
    priceChangePct: { m5: c("m5"), h1: c("h1"), h6: c("h6"), h24: c("h24") },
    txns: { m5: tx("m5"), h1: tx("h1") },
    pairAgeMinutes: p.pairCreatedAt ? (Date.now() - p.pairCreatedAt) / 60_000 : 0,
    socials: [...(p.info?.socials ?? []).map((s) => s.type), ...(p.info?.websites?.length ? ["website"] : [])],
    boosted: (p.boosts?.active ?? 0) > 0,
  };
}
