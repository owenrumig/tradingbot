import fs from "node:fs";
import path from "node:path";
import { config, LAMPORTS_PER_SOL } from "./config.js";
import type { MarketData } from "./data/market.js";
import type { PortfolioState, Position, Trade } from "./types.js";

/**
 * Paper-trading portfolio. Fills come from real (or mock) swap quotes, so price
 * impact and fees are reflected; only the on-chain transaction is simulated.
 */
export class Portfolio {
  private constructor(private market: MarketData, public state: PortfolioState) {}

  /** Load the saved paper account, or open a new one funded with STARTING_USD worth of SOL. */
  static async open(market: MarketData): Promise<Portfolio> {
    if (fs.existsSync(config.stateFile)) {
      const state = JSON.parse(fs.readFileSync(config.stateFile, "utf8")) as PortfolioState;
      // Accounts created before STARTING_USD existed: treat the first day's equity as the start.
      state.startingSol ??= state.dayStart.equitySol;
      state.startingUsd ??= NaN;
      state.startedAt ??= state.trades[0]?.time ?? new Date().toISOString();
      return new Portfolio(market, state);
    }
    const solUsd = await market.solPriceUsd();
    const startingSol = Math.floor((config.startingUsd / solUsd) * 1e6) / 1e6;
    const p = new Portfolio(market, {
      startingSol,
      startingUsd: config.startingUsd,
      startedAt: new Date().toISOString(),
      solBalance: startingSol,
      positions: {},
      trades: [],
      dayStart: { date: today(), equitySol: startingSol },
    });
    p.save();
    return p;
  }

  /** Read the saved account without opening a new one (for stats / dashboard). */
  static readState(): PortfolioState | null {
    if (!fs.existsSync(config.stateFile)) return null;
    return JSON.parse(fs.readFileSync(config.stateFile, "utf8")) as PortfolioState;
  }

  save() {
    fs.mkdirSync(path.dirname(config.stateFile), { recursive: true });
    const tmp = `${config.stateFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    fs.renameSync(tmp, config.stateFile);
  }

  /** Mark-to-market value of each position in SOL, using sell quotes (what we'd actually get). */
  async valuePositions(): Promise<Record<string, { valueSol: number; priceUsd: number | null }>> {
    const out: Record<string, { valueSol: number; priceUsd: number | null }> = {};
    const mints = Object.keys(this.state.positions);
    const markets = await this.market.getTokens(mints).catch(() => []);
    for (const mint of mints) {
      const pos = this.state.positions[mint];
      const m = markets.find((x) => x.mint === mint);
      let valueSol = 0;
      try {
        const q = await this.market.quoteSell(mint, BigInt(pos.tokenAmountRaw));
        valueSol = Number(q.outAmount) / LAMPORTS_PER_SOL;
      } catch {
        valueSol = 0; // no route = treat as worthless
      }
      out[mint] = { valueSol, priceUsd: m?.priceUsd ?? null };
    }
    return out;
  }

  async equitySol(): Promise<number> {
    const vals = await this.valuePositions();
    return this.state.solBalance + Object.values(vals).reduce((a, v) => a + v.valueSol, 0);
  }

  /** Roll the daily P&L baseline at UTC midnight. */
  async rollDay() {
    if (this.state.dayStart.date !== today()) {
      this.state.dayStart = { date: today(), equitySol: await this.equitySol() };
      this.save();
    }
  }

  async buy(mint: string, symbol: string, sol: number, priceUsd: number, thesis: string, by: Trade["by"]) {
    const lamports = BigInt(Math.floor(sol * LAMPORTS_PER_SOL));
    const q = await this.market.quoteBuy(mint, lamports);
    if (q.priceImpactPct > config.maxPriceImpactPct) {
      throw new Error(`price impact ${q.priceImpactPct.toFixed(2)}% exceeds limit ${config.maxPriceImpactPct}%`);
    }
    if (config.tradeMode === "live") throw new Error("live execution not implemented yet (paper mode only)");

    this.state.solBalance -= sol;
    const existing = this.state.positions[mint];
    if (existing) {
      existing.tokenAmountRaw = (BigInt(existing.tokenAmountRaw) + BigInt(q.outAmount)).toString();
      existing.costSol += sol;
    } else {
      this.state.positions[mint] = {
        mint, symbol, tokenAmountRaw: q.outAmount, costSol: sol,
        entryPriceUsd: priceUsd, peakPriceUsd: priceUsd, openedAt: new Date().toISOString(), thesis,
      };
    }
    const trade: Trade = { time: new Date().toISOString(), side: "buy", mint, symbol, sol, tokenAmountRaw: q.outAmount, priceUsd, reason: thesis, by };
    this.record(trade);
    return { trade, priceImpactPct: q.priceImpactPct };
  }

  async sell(mint: string, fraction: number, priceUsd: number, reason: string, by: Trade["by"]) {
    const pos = this.state.positions[mint];
    if (!pos) throw new Error(`no open position in ${mint}`);
    fraction = Math.min(1, Math.max(0, fraction));
    const total = BigInt(pos.tokenAmountRaw);
    const amount = fraction >= 1 ? total : (total * BigInt(Math.round(fraction * 10_000))) / 10_000n;
    if (amount <= 0n) throw new Error("sell amount rounds to zero");

    const q = await this.market.quoteSell(mint, amount);
    if (config.tradeMode === "live") throw new Error("live execution not implemented yet (paper mode only)");

    const solOut = Number(q.outAmount) / LAMPORTS_PER_SOL;
    const costPortion = pos.costSol * (Number(amount) / Number(total));
    const pnlSol = solOut - costPortion;

    this.state.solBalance += solOut;
    if (amount === total) {
      delete this.state.positions[mint];
    } else {
      pos.tokenAmountRaw = (total - amount).toString();
      pos.costSol -= costPortion;
    }
    const trade: Trade = {
      time: new Date().toISOString(), side: "sell", mint, symbol: pos.symbol, sol: solOut, tokenAmountRaw: amount.toString(), priceUsd, reason, pnlSol, by,
      peakPct: Math.round(((pos.peakPriceUsd - pos.entryPriceUsd) / pos.entryPriceUsd) * 1000) / 10,
      heldMinutes: Math.round((Date.now() - Date.parse(pos.openedAt)) / 6000) / 10,
      entryPriceUsd: pos.entryPriceUsd,
    };
    this.record(trade);
    return { trade, priceImpactPct: q.priceImpactPct };
  }

  private record(trade: Trade) {
    this.state.trades.push(trade);
    if (this.state.trades.length > 500) this.state.trades = this.state.trades.slice(-500);
    this.save();
    fs.mkdirSync(path.dirname(config.journalFile), { recursive: true });
    fs.appendFileSync(config.journalFile, JSON.stringify({ type: "trade", ...trade }) + "\n");
  }

  openPositions(): Position[] {
    return Object.values(this.state.positions);
  }
}

export function today() {
  return new Date().toISOString().slice(0, 10);
}

/** Write the latest view of the account for the dashboard, and append an equity point. */
export function writeSnapshot(snapshot: object, equityPoint: { time: string; equitySol: number; solUsd: number }) {
  fs.mkdirSync(path.dirname(config.snapshotFile), { recursive: true });
  const tmp = `${config.snapshotFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(snapshot));
  fs.renameSync(tmp, config.snapshotFile);
  fs.appendFileSync(config.equityFile, JSON.stringify(equityPoint) + "\n");
}
