import { config } from "../config.js";
import type { MarketData } from "../data/market.js";
import type { Portfolio } from "../portfolio.js";
import { buyPause, checkBuy, inCooldown, passesMarketFilter } from "../risk.js";
import type { SafetyReport, TokenMarket } from "../types.js";
import { analyzeToken, type Analysis } from "./analyst.js";

/**
 * The actions available to an orchestrator (LLM or rules), shared so both go
 * through the same safety gates. One instance per cycle.
 */
export class Desk {
  candidates = new Map<string, { market: TokenMarket; safety: SafetyReport }>();
  analyses = new Map<string, Analysis>();
  /** Rules-strategy scores, keyed by mint (rules mode only). */
  scores = new Map<string, { total: number; parts: Record<string, number>; vetoes: string[] }>();
  scanned = 0;
  /** Everything discovered this cycle, and safety verdicts for the ones checked (for npm run backtest). */
  discovered: TokenMarket[] = [];
  safetyOk = new Map<string, boolean>();
  rejected: string[] = [];
  actions: string[] = [];

  constructor(
    private market: MarketData,
    private portfolio: Portfolio,
    private log: (s: string) => void,
    private by: "orchestrator" | "rules",
  ) {}

  /** Scout + safety workers: discover, filter, and safety-check candidates. */
  async scan() {
    const all = await this.market.discoverCandidates();
    this.discovered = all;
    const rejected: string[] = [];
    const passing: TokenMarket[] = [];
    for (const t of all) {
      if (this.portfolio.state.positions[t.mint]) continue;
      if (inCooldown(this.portfolio, t.mint)) { rejected.push(`${t.symbol}: cooldown after loss`); continue; }
      const f = passesMarketFilter(t);
      if (!f.ok) { rejected.push(`${t.symbol}: ${f.reason}`); continue; }
      passing.push(t);
    }
    // Strongest 1h volume first; safety-check only the top few to limit API calls.
    passing.sort((a, b) => b.volume.h1 - a.volume.h1);
    const top = passing.slice(0, config.maxCandidates);
    const safeties = await Promise.all(top.map((t) => this.market.safety(t.mint)));
    for (let i = 0; i < top.length; i++) {
      const s = safeties[i];
      this.safetyOk.set(top[i].mint, s.ok);
      if (!s.ok) { rejected.push(`${top[i].symbol}: ${s.reason}`); continue; }
      this.candidates.set(top[i].mint, { market: top[i], safety: s });
    }
    this.scanned = all.length;
    this.rejected = rejected;
    this.log(`scan: ${all.length} found, ${this.candidates.size} passed filters + safety`);
    return { scanned: all.length, candidates: [...this.candidates.values()].map(({ market: m, safety: s }) => summarize(m, s)), rejected: rejected.slice(0, 25) };
  }

  logLine(s: string) {
    this.log(s);
  }

  /** Open positions with fresh market data and P&L (by sell quote). */
  async positionMarkets() {
    const positions = this.portfolio.openPositions();
    if (!positions.length) return [];
    const [markets, vals] = await Promise.all([
      this.market.getTokens(positions.map((p) => p.mint)).catch(() => [] as TokenMarket[]),
      this.portfolio.valuePositions(),
    ]);
    return positions.map((pos) => ({
      pos,
      market: markets.find((m) => m.mint === pos.mint),
      pnlPct: ((vals[pos.mint]?.valueSol ?? 0) / pos.costSol - 1) * 100,
    }));
  }

  /** What this cycle looked at, for the dashboard. */
  scanReport() {
    return {
      scanned: this.scanned,
      candidates: [...this.candidates.values()].map(({ market: m, safety: s }) => ({
        ...summarize(m, s),
        score: this.scores.get(m.mint) ?? null,
        analysis: this.analyses.get(m.mint) ?? null,
      })),
      rejected: this.rejected.slice(0, 40),
    };
  }

  /** Analyst worker. */
  async analyze(mint: string) {
    const c = this.candidates.get(mint);
    if (!c) return { error: "unknown mint; call list_candidates first and use a mint from it" };
    const cached = this.analyses.get(mint);
    if (cached) return cached;
    const a = await analyzeToken(c.market, c.safety);
    this.analyses.set(mint, a);
    this.log(`analyst ${c.market.symbol}: ${a.verdict} (${a.conviction}) ${a.thesis}`);
    return a;
  }

  async portfolioView() {
    const vals = await this.portfolio.valuePositions();
    const equity = this.portfolio.state.solBalance + Object.values(vals).reduce((a, v) => a + v.valueSol, 0);
    const start = this.portfolio.state.dayStart.equitySol;
    return {
      mode: config.tradeMode,
      sol_balance: round(this.portfolio.state.solBalance),
      equity_sol: round(equity),
      day_pnl_pct: round(((equity - start) / start) * 100, 2),
      buying_paused: await buyPause(this.portfolio),
      limits: {
        max_position_sol: config.maxPositionSol, max_open_positions: config.maxOpenPositions,
        max_exposure_pct: config.maxPortfolioExposurePct, stop_loss_pct: config.stopLossPct,
        take_profit_pct: config.takeProfitPct, trailing_stop_pct: config.trailingStopPct, max_hold_minutes: config.maxHoldMinutes,
      },
      positions: this.portfolio.openPositions().map((p) => {
        const v = vals[p.mint];
        return {
          mint: p.mint, symbol: p.symbol, cost_sol: round(p.costSol), value_sol: round(v?.valueSol ?? 0),
          pnl_pct: round(((v?.valueSol ?? 0) / p.costSol - 1) * 100, 1),
          held_minutes: Math.round((Date.now() - Date.parse(p.openedAt)) / 60_000),
          entry_thesis: p.thesis,
        };
      }),
      recent_trades: this.portfolio.state.trades.slice(-8).map((t) => ({ time: t.time, side: t.side, symbol: t.symbol, sol: round(t.sol), pnl_sol: t.pnlSol === undefined ? undefined : round(t.pnlSol), reason: t.reason })),
    };
  }

  /** Executor, behind the risk manager. Requires a fresh safety pass and a "buy" analysis this cycle. */
  async buy(mint: string, sol: number, thesis: string) {
    const c = this.candidates.get(mint);
    if (!c) return { ok: false, error: "mint is not a vetted candidate this cycle" };
    if (this.by === "orchestrator") {
      const a = this.analyses.get(mint);
      if (!a) return { ok: false, error: "run analyze_token on this mint before buying" };
      if (a.verdict !== "buy") return { ok: false, error: `analyst verdict is "${a.verdict}", not buy` };
    }
    const r = await checkBuy(this.portfolio, mint, sol);
    if (!r.ok) return { ok: false, error: r.reason };
    try {
      const { trade, priceImpactPct } = await this.portfolio.buy(mint, c.market.symbol, r.sol, c.market.priceUsd, thesis, this.by);
      const msg = `BUY ${c.market.symbol} ${r.sol} SOL @ $${c.market.priceUsd} (impact ${priceImpactPct.toFixed(2)}%)`;
      this.log(msg); this.actions.push(msg);
      return { ok: true, filled_sol: trade.sol, note: r.note };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }

  async sell(mint: string, fraction: number, reason: string) {
    const pos = this.portfolio.state.positions[mint];
    if (!pos) return { ok: false, error: "no open position in that mint" };
    const [m] = await this.market.getTokens([mint]).catch(() => []);
    try {
      const { trade } = await this.portfolio.sell(mint, fraction, m?.priceUsd ?? 0, reason, this.by);
      const msg = `SELL ${pos.symbol} ${Math.round(fraction * 100)}% for ${trade.sol.toFixed(4)} SOL (pnl ${trade.pnlSol?.toFixed(4)})`;
      this.log(msg); this.actions.push(msg);
      return { ok: true, received_sol: round(trade.sol), pnl_sol: round(trade.pnlSol ?? 0) };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }
}

function summarize(m: TokenMarket, s: SafetyReport) {
  const buys = m.txns.h1.buys, sells = m.txns.h1.sells;
  return {
    mint: m.mint, symbol: m.symbol, price_usd: m.priceUsd, mcap_usd: Math.round(m.marketCapUsd),
    liquidity_usd: Math.round(m.liquidityUsd), vol_1h_usd: Math.round(m.volume.h1),
    chg_5m: round(m.priceChangePct.m5, 1), chg_1h: round(m.priceChangePct.h1, 1), chg_6h: round(m.priceChangePct.h6, 1),
    buy_sell_ratio_1h: sells ? round(buys / sells, 2) : buys, age_min: Math.round(m.pairAgeMinutes),
    rug_score: s.score, warnings: s.risks.map((r) => r.name).slice(0, 5), socials: m.socials, boosted: m.boosted,
  };
}

function round(n: number, d = 4) {
  const f = 10 ** d;
  return Math.round(n * f) / f;
}
