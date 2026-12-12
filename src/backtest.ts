import fs from "node:fs";
import { scoreToken } from "./agents/rules.js";
import { config } from "./config.js";
import type { MarketRow } from "./recorder.js";
import { passesMarketFilter } from "./risk.js";
import type { SafetyReport, TokenMarket } from "./types.js";

/**
 * Replays recorded scans (data/market.jsonl) through several strategies, with the
 * same filters, score code, stops and approximate fees as the live bot.
 *
 *   npm run backtest                 # uses data/market.jsonl
 *   npm run backtest -- path/to/market.jsonl
 *
 * Caveats: prices are sampled once per cycle (exits fill at the next sampled price,
 * which is realistic for gaps but coarse); RugCheck safety is only known for tokens
 * the bot checked, so other tokens count as "unknown" (shown separately).
 */

const FEE_ROUND_TRIP_PCT = 2.5; // ~1.25% per side on pump/raydium AMMs, observed in quotes
const POSITION_USD = 10;

interface Snap { t: number; rows: Map<string, MarketRow> }

function load(file: string): Snap[] {
  if (!fs.existsSync(file)) {
    console.error(`No recorded data at ${file}. Run the bot (npm start) for a few hours first; it records every scan.`);
    process.exit(1);
  }
  const snaps: Snap[] = [];
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    try {
      const j = JSON.parse(line) as { t: string; rows: MarketRow[] };
      snaps.push({ t: Date.parse(j.t), rows: new Map(j.rows.map((r) => [r[0], r])) });
    } catch { /* partial line */ }
  }
  return snaps.sort((a, b) => a.t - b.t);
}

function toMarket(r: MarketRow): TokenMarket {
  const [mint, symbol, priceUsd, liquidityUsd, marketCapUsd, vm5, vh1, vh6, cm5, ch1, ch6, bm5, sm5, bh1, sh1, age, boosted] = r;
  return {
    mint, symbol, name: symbol, pairAddress: "", dexId: "", priceUsd, liquidityUsd, fdvUsd: marketCapUsd, marketCapUsd,
    volume: { m5: vm5, h1: vh1, h6: vh6, h24: 0 }, priceChangePct: { m5: cm5, h1: ch1, h6: ch6, h24: 0 },
    txns: { m5: { buys: bm5, sells: sm5 }, h1: { buys: bh1, sells: sh1 } }, pairAgeMinutes: age, socials: [], boosted: boosted === 1,
  };
}
const SAFE: SafetyReport = { mint: "", score: 0, risks: [], dangerFlags: [], ok: true };

interface Exit { stopPct: number; takeProfitPct: number; trailingPct: number; maxHoldMin: number }
interface Strategy { name: string; entry: (t: TokenMarket) => boolean; exit?: Partial<Exit> }

const ratio = (b: number, s: number) => (s === 0 ? (b > 0 ? 3 : 1) : b / s);
const baseExit: Exit = { stopPct: config.stopLossPct, takeProfitPct: config.takeProfitPct, trailingPct: config.trailingStopPct, maxHoldMin: config.maxHoldMinutes };

const STRATEGIES: Strategy[] = [
  { name: "baseline: buy anything passing filters", entry: (t) => passesMarketFilter(t).ok },
  { name: `current rules (score >= ${config.rulesMinScore})`, entry: (t) => passesMarketFilter(t).ok && scoreToken(t, SAFE).total >= config.rulesMinScore },
  { name: "current rules, 40% stop", entry: (t) => passesMarketFilter(t).ok && scoreToken(t, SAFE).total >= config.rulesMinScore, exit: { stopPct: 40 } },
  { name: "no chase: score>=60 and 1h <= +30%", entry: (t) => passesMarketFilter(t).ok && scoreToken(t, SAFE).total >= config.rulesMinScore && t.priceChangePct.h1 <= 30 },
  {
    name: "pullback: 6h up 40%+, 1h -25..0%, 5m bouncing",
    entry: (t) => passesMarketFilter(t).ok && t.priceChangePct.h6 >= 40 && t.priceChangePct.h1 <= 0 && t.priceChangePct.h1 >= -25 &&
      t.priceChangePct.m5 > 0 && ratio(t.txns.m5.buys, t.txns.m5.sells) >= 1.2,
  },
  {
    name: "early: young pair (<3h), 1h +5..40%, strong buyers",
    entry: (t) => passesMarketFilter(t).ok && t.pairAgeMinutes < 180 && t.priceChangePct.h1 >= 5 && t.priceChangePct.h1 <= 40 &&
      t.priceChangePct.m5 >= 0 && ratio(t.txns.h1.buys, t.txns.h1.sells) >= 1.3,
  },
];

interface Trade { mint: string; symbol: string; entryT: number; exitT: number; retPct: number; peakPct: number; reason: string; safety: 0 | 1 | null }

function run(snaps: Snap[], s: Strategy): Trade[] {
  const ex = { ...baseExit, ...s.exit };
  const open = new Map<string, { entry: number; peak: number; t: number; lastSeen: number; lastPrice: number; symbol: string; safety: 0 | 1 | null }>();
  const lossCooldown = new Map<string, number>();
  const done = new Set<string>(); // one trade per token per run window, like a cooldown
  const trades: Trade[] = [];

  for (const snap of snaps) {
    // exits
    for (const [mint, p] of open) {
      const r = snap.rows.get(mint);
      let reason: string | null = null;
      let price = p.lastPrice;
      if (r) {
        price = r[2]; p.lastSeen = snap.t; p.lastPrice = price;
        p.peak = Math.max(p.peak, price);
        const ch = (price / p.entry - 1) * 100, fromPeak = (price / p.peak - 1) * 100, gain = (p.peak / p.entry - 1) * 100;
        if (ch <= -ex.stopPct) reason = "stop loss";
        else if (ch >= ex.takeProfitPct) reason = "take profit";
        else if (gain > 20 && fromPeak <= -ex.trailingPct) reason = "trailing stop";
        else if ((snap.t - p.t) / 60000 >= ex.maxHoldMin) reason = "max hold";
      } else if (snap.t - p.lastSeen > 15 * 60000) {
        reason = "no data (closed at last price)";
      }
      if (reason) {
        const retPct = (price / p.entry - 1) * 100 - FEE_ROUND_TRIP_PCT;
        trades.push({ mint, symbol: p.symbol, entryT: p.t, exitT: snap.t, retPct, peakPct: (p.peak / p.entry - 1) * 100, reason, safety: p.safety });
        open.delete(mint);
        if (retPct < 0) lossCooldown.set(mint, snap.t + 120 * 60000);
      }
    }
    // entries (max 2 per cycle, max open like the bot)
    let buys = 0;
    for (const r of snap.rows.values()) {
      if (buys >= config.rulesMaxBuysPerCycle || open.size >= config.maxOpenPositions) break;
      const mint = r[0];
      if (open.has(mint) || done.has(mint) || r[17] === 0 || (lossCooldown.get(mint) ?? 0) > snap.t) continue;
      const t = toMarket(r);
      if (!s.entry(t)) continue;
      open.set(mint, { entry: r[2], peak: r[2], t: snap.t, lastSeen: snap.t, lastPrice: r[2], symbol: r[1], safety: r[17] });
      done.add(mint);
      buys++;
    }
  }
  // positions still open at the end: mark at last price
  const end = snaps[snaps.length - 1]?.t ?? 0;
  for (const [mint, p] of open) {
    trades.push({ mint, symbol: p.symbol, entryT: p.t, exitT: end, retPct: (p.lastPrice / p.entry - 1) * 100 - FEE_ROUND_TRIP_PCT, peakPct: (p.peak / p.entry - 1) * 100, reason: "still open (marked)", safety: p.safety });
  }
  return trades;
}

function summarize(name: string, trades: Trade[]) {
  const n = trades.length;
  const wins = trades.filter((t) => t.retPct > 0);
  const pnl = trades.reduce((a, t) => a + (t.retPct / 100) * POSITION_USD, 0);
  const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  const reasons = new Map<string, number>();
  for (const t of trades) reasons.set(t.reason, (reasons.get(t.reason) ?? 0) + 1);
  return {
    strategy: name,
    trades: n,
    "win %": n ? Math.round((wins.length / n) * 100) : 0,
    "avg trade %": +avg(trades.map((t) => t.retPct)).toFixed(1),
    "avg best gain %": +avg(trades.map((t) => t.peakPct)).toFixed(1),
    [`P&L ($${POSITION_USD}/trade)`]: +pnl.toFixed(2),
    exits: [...reasons].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${v} ${k}`).join(", "),
  };
}

const file = process.argv[2] ?? config.marketFile;
const snaps = load(file);
if (snaps.length < 2) {
  console.error("Need at least two recorded scans.");
  process.exit(1);
}
const hours = (snaps[snaps.length - 1].t - snaps[0].t) / 3_600_000;
const mints = new Set(snaps.flatMap((s) => [...s.rows.keys()]));
console.log(`Replaying ${snaps.length} scans over ${hours.toFixed(1)}h, ${mints.size} tokens, from ${file}`);
console.log(`Exits: stop ${baseExit.stopPct}%, take profit ${baseExit.takeProfitPct}%, trailing ${baseExit.trailingPct}%, max hold ${baseExit.maxHoldMin}m; fees ${FEE_ROUND_TRIP_PCT}% round trip`);
if (hours < 6) console.log("Note: under 6 hours of data. Treat results as a rough signal; a day or more is much better.");

const rows = STRATEGIES.map((s) => summarize(s.name, run(snaps, s)));
console.table(rows);
const safetyChecked = STRATEGIES.map((s) => summarize(s.name, run(snaps, s).filter((t) => t.safety === 1)));
console.log("Same, counting only trades in tokens that passed the RugCheck safety check (what the live bot can actually buy):");
console.table(safetyChecked.map(({ exits: _e, ...r }) => r));
