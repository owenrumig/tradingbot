import { config, LAMPORTS_PER_SOL } from "../config.js";
import type { Quote, SafetyReport, TokenMarket } from "../types.js";
import type { MarketData } from "./market.js";

/**
 * Offline fake market for testing the whole pipeline with no network.
 * Prices are a deterministic function of wall-clock time, so separate runs agree.
 */
const DECIMALS = 6;
const SOL_USD = 200;

interface MockSpec { mint: string; symbol: string; basePrice: number; liq: number; drift: number; vol: number; rug: boolean; ageMin: number }

const SPECS: MockSpec[] = [
  { mint: "MOCKdoge111", symbol: "MDOGE", basePrice: 0.0012, liq: 85_000, drift: 0.8, vol: 0.25, rug: false, ageMin: 90 },
  { mint: "MOCKcat2222", symbol: "MCAT", basePrice: 0.00031, liq: 42_000, drift: -0.4, vol: 0.35, rug: false, ageMin: 240 },
  { mint: "MOCKrug3333", symbol: "RUGME", basePrice: 0.004, liq: 60_000, drift: 1.5, vol: 0.2, rug: true, ageMin: 30 },
  { mint: "MOCKfrog444", symbol: "MFROG", basePrice: 0.000088, liq: 12_000, drift: 0.2, vol: 0.5, rug: false, ageMin: 50 },
  { mint: "MOCKape5555", symbol: "MAPE", basePrice: 0.021, liq: 230_000, drift: 0.3, vol: 0.15, rug: false, ageMin: 1_500 },
];

function priceAt(s: MockSpec, tMs: number): number {
  const h = tMs / 3_600_000;
  const wave = Math.sin(h * 3 + s.basePrice * 1e5) * s.vol + Math.sin(h * 11 + s.liq) * s.vol * 0.4;
  return s.basePrice * Math.exp(s.drift * Math.sin(h / 5) + wave);
}

function pct(a: number, b: number) {
  return b === 0 ? 0 : ((a - b) / b) * 100;
}

export class MockMarketData implements MarketData {
  private spec(mint: string) {
    return SPECS.find((s) => s.mint === mint);
  }

  private toMarket(s: MockSpec): TokenMarket {
    const now = Date.now();
    const p = priceAt(s, now);
    const vol1h = s.liq * (0.3 + Math.abs(Math.sin(now / 1e6 + s.liq)) * 0.8);
    return {
      mint: s.mint,
      symbol: s.symbol,
      name: `Mock ${s.symbol}`,
      pairAddress: `pair-${s.mint}`,
      dexId: "raydium",
      priceUsd: p,
      liquidityUsd: s.liq,
      fdvUsd: p * 1e9,
      marketCapUsd: p * 1e9,
      volume: { m5: vol1h / 12, h1: vol1h, h6: vol1h * 5, h24: vol1h * 18 },
      priceChangePct: {
        m5: pct(p, priceAt(s, now - 5 * 60_000)),
        h1: pct(p, priceAt(s, now - 3_600_000)),
        h6: pct(p, priceAt(s, now - 6 * 3_600_000)),
        h24: pct(p, priceAt(s, now - 24 * 3_600_000)),
      },
      txns: { m5: { buys: 40, sells: 25 }, h1: { buys: 420, sells: 310 } },
      pairAgeMinutes: s.ageMin,
      socials: s.rug ? [] : ["twitter", "telegram"],
      boosted: s.rug,
    };
  }

  async discoverCandidates() {
    return SPECS.map((s) => this.toMarket(s));
  }

  async getTokens(mints: string[]) {
    return mints.map((m) => this.spec(m)).filter((s): s is MockSpec => !!s).map((s) => this.toMarket(s));
  }

  async safety(mint: string): Promise<SafetyReport> {
    const s = this.spec(mint);
    if (!s) return { mint, score: Infinity, risks: [], dangerFlags: [], ok: false, reason: "unknown token" };
    if (s.rug) {
      const risks = [{ name: "Mint Authority still enabled", level: "danger" }, { name: "Top 10 holders high ownership", level: "danger" }];
      return { mint, score: 18_000, risks, dangerFlags: risks.map((r) => r.name), ok: false, reason: "danger: mint authority, holder concentration" };
    }
    return { mint, score: 300, risks: [{ name: "Low amount of LP Providers", level: "warn" }], dangerFlags: [], ok: 300 <= config.maxRugScore };
  }

  async quoteBuy(mint: string, lamports: bigint): Promise<Quote> {
    const s = this.spec(mint);
    if (!s) throw new Error(`no route for ${mint}`);
    const usdIn = (Number(lamports) / LAMPORTS_PER_SOL) * SOL_USD;
    const impact = usdIn / (s.liq / 2 + usdIn); // constant-product approximation
    const tokens = (usdIn / priceAt(s, Date.now())) * (1 - impact) * 0.9975; // 0.25% fee
    return { inAmount: lamports.toString(), outAmount: BigInt(Math.floor(tokens * 10 ** DECIMALS)).toString(), priceImpactPct: impact * 100 };
  }

  async quoteSell(mint: string, raw: bigint): Promise<Quote> {
    const s = this.spec(mint);
    if (!s) throw new Error(`no route for ${mint}`);
    const usdOut = (Number(raw) / 10 ** DECIMALS) * priceAt(s, Date.now());
    const impact = usdOut / (s.liq / 2 + usdOut);
    const sol = (usdOut / SOL_USD) * (1 - impact) * 0.9975;
    return { inAmount: raw.toString(), outAmount: BigInt(Math.floor(sol * LAMPORTS_PER_SOL)).toString(), priceImpactPct: impact * 100 };
  }

  async solPriceUsd() {
    return SOL_USD;
  }
}
