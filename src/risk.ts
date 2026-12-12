import { config } from "./config.js";
import type { MarketData } from "./data/market.js";
import type { Portfolio } from "./portfolio.js";
import type { TokenMarket, Trade } from "./types.js";

/**
 * Hard rules enforced in code. The orchestrator can only act *within* these limits:
 * every buy goes through checkBuy, and the monitor exits positions on its own.
 */

export function passesMarketFilter(t: TokenMarket): { ok: boolean; reason?: string } {
  if (t.liquidityUsd < config.minLiquidityUsd) return { ok: false, reason: `liquidity $${Math.round(t.liquidityUsd)} < $${config.minLiquidityUsd}` };
  if (t.volume.h1 < config.minVolume1hUsd) return { ok: false, reason: `1h volume $${Math.round(t.volume.h1)} < $${config.minVolume1hUsd}` };
  if (t.pairAgeMinutes < config.minPairAgeMinutes) return { ok: false, reason: `pair only ${t.pairAgeMinutes.toFixed(0)}m old` };
  if (t.pairAgeMinutes > config.maxPairAgeHours * 60) return { ok: false, reason: `pair older than ${config.maxPairAgeHours}h` };
  if (t.priceUsd <= 0) return { ok: false, reason: "no price" };
  return { ok: true };
}

export async function checkBuy(
  portfolio: Portfolio,
  mint: string,
  requestedSol: number,
): Promise<{ ok: true; sol: number; note?: string } | { ok: false; reason: string }> {
  if (!(requestedSol > 0)) return { ok: false, reason: "size must be positive" };

  const pause = await buyPause(portfolio);
  if (pause) return { ok: false, reason: pause };

  const open = portfolio.openPositions();
  if (!portfolio.state.positions[mint] && open.length >= config.maxOpenPositions) {
    return { ok: false, reason: `already at max ${config.maxOpenPositions} open positions` };
  }

  const equity = await portfolio.equitySol();
  const exposure = open.reduce((a, p) => a + p.costSol, 0);
  const maxExposure = (equity * config.maxPortfolioExposurePct) / 100;
  const existing = portfolio.state.positions[mint]?.costSol ?? 0;

  let sol = Math.min(requestedSol, config.maxPositionSol - existing, maxExposure - exposure, portfolio.state.solBalance - 0.01);
  sol = Math.floor(sol * 1000) / 1000;
  if (sol < 0.01) return { ok: false, reason: "no room under position / exposure / balance limits" };
  return { ok: true, sol, note: sol < requestedSol ? `size clamped from ${requestedSol} to ${sol} SOL by risk limits` : undefined };
}

/** Why buying is paused right now, or null. */
export async function buyPause(portfolio: Portfolio): Promise<string | null> {
  if (await dailyLossLimitHit(portfolio)) return `daily loss limit (${config.dailyLossLimitPct}%) hit; buying resumes at UTC midnight`;
  const sells = portfolio.state.trades.filter((t) => t.side === "sell");
  let streak = 0;
  for (let i = sells.length - 1; i >= 0 && (sells[i].pnlSol ?? 0) < 0; i--) streak++;
  if (streak >= config.lossStreakLimit) {
    const resume = Date.parse(sells[sells.length - 1].time) + config.lossStreakPauseMinutes * 60_000;
    if (Date.now() < resume) {
      return `${streak} losing trades in a row; buying paused until ${new Date(resume).toISOString().slice(11, 16)} UTC`;
    }
  }
  return null;
}

export async function dailyLossLimitHit(portfolio: Portfolio): Promise<boolean> {
  const equity = await portfolio.equitySol();
  const start = portfolio.state.dayStart.equitySol;
  return start > 0 && ((start - equity) / start) * 100 >= config.dailyLossLimitPct;
}

/** Recently stopped-out tokens: don't let the orchestrator revenge-buy them. */
export function inCooldown(portfolio: Portfolio, mint: string, minutes = 120): boolean {
  const cutoff = Date.now() - minutes * 60_000;
  return portfolio.state.trades.some(
    (t: Trade) => t.mint === mint && t.side === "sell" && (t.pnlSol ?? 0) < 0 && Date.parse(t.time) > cutoff,
  );
}

/**
 * Position monitor: runs every cycle, before and independent of the orchestrator.
 * Exits on stop loss, take profit, trailing stop, or max hold time.
 */
export async function runMonitor(portfolio: Portfolio, market: MarketData, log: (s: string) => void) {
  const positions = portfolio.openPositions();
  if (!positions.length) return;
  const markets = await market.getTokens(positions.map((p) => p.mint)).catch(() => []);

  for (const pos of positions) {
    const m = markets.find((x) => x.mint === pos.mint);
    if (!m) {
      log(`monitor: no market data for ${pos.symbol}, skipping`);
      continue;
    }
    const price = m.priceUsd;
    if (price > pos.peakPriceUsd) pos.peakPriceUsd = price;
    const changePct = ((price - pos.entryPriceUsd) / pos.entryPriceUsd) * 100;
    const fromPeakPct = ((price - pos.peakPriceUsd) / pos.peakPriceUsd) * 100;
    const heldMin = (Date.now() - Date.parse(pos.openedAt)) / 60_000;

    let reason: string | null = null;
    if (changePct <= -config.stopLossPct) reason = `stop loss (${changePct.toFixed(1)}%)`;
    else if (changePct >= config.takeProfitPct) reason = `take profit (+${changePct.toFixed(1)}%)`;
    else if (changePct > 20 && fromPeakPct <= -config.trailingStopPct) reason = `trailing stop (${fromPeakPct.toFixed(1)}% from peak)`;
    else if (heldMin >= config.maxHoldMinutes) reason = `max hold time ${config.maxHoldMinutes}m`;
    else if (m.liquidityUsd < config.minLiquidityUsd / 2) reason = `liquidity collapsing ($${Math.round(m.liquidityUsd)})`;

    if (reason) {
      try {
        const { trade } = await portfolio.sell(pos.mint, 1, price, `monitor: ${reason}`, "monitor");
        log(`monitor SELL ${pos.symbol}: ${reason}, got ${trade.sol.toFixed(4)} SOL (pnl ${trade.pnlSol?.toFixed(4)})`);
      } catch (err) {
        log(`monitor: failed to exit ${pos.symbol}: ${String(err)}`);
      }
    }
  }
  portfolio.save();
}
