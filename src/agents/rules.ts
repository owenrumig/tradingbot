import { config } from "../config.js";
import type { SafetyReport, TokenMarket } from "../types.js";
import type { Desk } from "./tools.js";

/**
 * Rule-based orchestrator: no LLM, no API cost.
 *
 * Entries: each vetted candidate gets a 0-100 score from momentum, buy pressure,
 * volume trend, liquidity health and safety. The best scores above RULES_MIN_SCORE
 * are bought, sized by score.
 * Exits: the code monitor handles stop loss / take profit / trailing / max hold;
 * on top of that, rules cut positions whose momentum has died or reversed.
 */

export interface ScoreBreakdown {
  total: number;
  parts: Record<string, number>;
  vetoes: string[];
}

/** Pure scoring function: easy to test and tune. */
export function scoreToken(t: TokenMarket, s: SafetyReport): ScoreBreakdown {
  const parts: Record<string, number> = {};
  const vetoes: string[] = [];
  const { m5, h1, h6 } = t.priceChangePct;

  // --- Momentum (max 30): a strong but not exhausted 1h move ---
  if (h1 >= 10 && h1 <= 80) parts.momentum = 30;
  else if (h1 > 80 && h1 <= 150) parts.momentum = 15;
  else if (h1 >= 3 && h1 < 10) parts.momentum = 12;
  else parts.momentum = 0;
  if (h1 > 200 || h6 > 500) vetoes.push(`already extended (1h ${h1.toFixed(0)}%, 6h ${h6.toFixed(0)}%)`);
  if (h1 < -10) vetoes.push(`downtrend (1h ${h1.toFixed(0)}%)`);

  // --- Short-term confirmation (max 10): not dumping right now, not a vertical blow-off ---
  if (m5 > 25) vetoes.push(`5m blow-off (+${m5.toFixed(0)}%)`);
  else if (m5 < -8) vetoes.push(`dumping now (5m ${m5.toFixed(0)}%)`);
  else parts.confirmation = m5 >= 0 ? 10 : 5;

  // --- Buy pressure (max 20) ---
  const r1h = ratio(t.txns.h1.buys, t.txns.h1.sells);
  const r5m = ratio(t.txns.m5.buys, t.txns.m5.sells);
  parts.buyPressure = clamp((r1h - 1) * 25, 0, 12) + clamp((r5m - 1) * 16, 0, 8);
  if (r5m < 0.6 && t.txns.m5.sells >= 10) vetoes.push(`heavy selling in last 5m (buy/sell ${r5m.toFixed(2)})`);

  // --- Volume trend (max 20): is activity accelerating? ---
  const pace5m = t.volume.m5 * 12; // 5m volume at hourly pace
  const avg1hOver6h = t.volume.h6 / 6;
  parts.volumeTrend =
    clamp((pace5m / Math.max(t.volume.h1, 1) - 0.7) * 20, 0, 10) +
    clamp((t.volume.h1 / Math.max(avg1hOver6h, 1) - 1) * 10, 0, 10);
  if (pace5m < t.volume.h1 * 0.35) vetoes.push(`volume fading (5m pace ${Math.round(pace5m)} vs 1h ${Math.round(t.volume.h1)})`);
  const txCount = t.txns.h1.buys + t.txns.h1.sells;
  if (txCount < 100) vetoes.push(`thin activity (${txCount} txns/1h)`);

  // --- Liquidity health (max 10): enough liquidity relative to market cap to exit ---
  const liqRatio = t.liquidityUsd / Math.max(t.marketCapUsd, 1);
  parts.liquidity = liqRatio >= 0.15 ? 10 : liqRatio >= 0.08 ? 6 : liqRatio >= 0.04 ? 2 : 0;
  if (liqRatio < 0.02) vetoes.push(`liquidity only ${(liqRatio * 100).toFixed(1)}% of mcap`);

  // --- Safety & legitimacy (max 10) ---
  const warns = s.risks.filter((r) => r.level !== "danger").length;
  parts.safety = clamp(10 - warns * 3 - (s.score > 500 ? 3 : 0), 0, 10);
  if (t.socials.length > 0) parts.safety = Math.min(10, parts.safety + 2);

  const total = Math.round(Object.values(parts).reduce((a, b) => a + b, 0));
  return { total: vetoes.length ? 0 : total, parts: roundParts(parts), vetoes };
}

export async function runRules(desk: Desk): Promise<string> {
  const notes: string[] = [];

  // 1. Exits beyond the monitor's hard stops: dead or reversing momentum.
  for (const { pos, market: m, pnlPct } of await desk.positionMarkets()) {
    if (!m) continue;
    const heldMin = (Date.now() - Date.parse(pos.openedAt)) / 60_000;
    const r5m = ratio(m.txns.m5.buys, m.txns.m5.sells);
    if (heldMin >= 30 && Math.abs(pnlPct) < 10 && m.volume.m5 * 12 < m.volume.h1 * 0.3) {
      await desk.sell(pos.mint, 1, `rules: momentum died (flat ${pnlPct.toFixed(1)}% after ${heldMin.toFixed(0)}m, volume fading)`);
    } else if (pnlPct > 30 && m.priceChangePct.m5 < -10 && r5m < 0.8) {
      await desk.sell(pos.mint, 0.5, `rules: locking half (+${pnlPct.toFixed(0)}%) as sellers take over`);
    }
  }

  // 2. Entries.
  await desk.scan();
  const scored = [...desk.candidates.values()]
    .map(({ market, safety }) => ({ market, score: scoreToken(market, safety) }))
    .map((x) => (desk.scores.set(x.market.mint, x.score), x))
    .sort((a, b) => b.score.total - a.score.total);

  for (const { market, score } of scored) {
    const why = score.vetoes.length ? `veto: ${score.vetoes.join("; ")}` : formatParts(score.parts);
    notes.push(`${market.symbol}=${score.total}`);
    desk.logLine(`rules score ${market.symbol}: ${score.total} ${why}`);
  }

  const picks = scored.filter((x) => x.score.total >= config.rulesMinScore).slice(0, config.rulesMaxBuysPerCycle);
  for (const { market, score } of picks) {
    // Size from 30% of max at the threshold up to 100% at a score of 90+.
    const t = clamp((score.total - config.rulesMinScore) / Math.max(90 - config.rulesMinScore, 1), 0, 1);
    const sol = Math.round(config.maxPositionSol * (0.3 + 0.7 * t) * 1000) / 1000;
    await desk.buy(market.mint, sol, `rules: score ${score.total}/100 (${formatParts(score.parts)})`);
  }

  const scores = notes.length ? `scores: ${notes.join(", ")}` : "no vetted candidates";
  return desk.actions.length ? `rules: ${desk.actions.join("; ")} | ${scores}` : `rules: no trades | ${scores}`;
}

const PART_NAMES: Record<string, string> = {
  momentum: "momentum", confirmation: "confirmation", buyPressure: "buy pressure",
  volumeTrend: "volume trend", liquidity: "liquidity", safety: "safety",
};
export function formatParts(parts: Record<string, number>) {
  return Object.entries(parts).map(([k, v]) => `${PART_NAMES[k] ?? k} ${v}`).join(", ");
}

function ratio(buys: number, sells: number) {
  return sells === 0 ? (buys > 0 ? 3 : 1) : buys / sells;
}
function clamp(n: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, n));
}
function roundParts(p: Record<string, number>) {
  return Object.fromEntries(Object.entries(p).map(([k, v]) => [k, Math.round(v * 10) / 10]));
}
