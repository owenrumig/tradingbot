import fs from "node:fs";
import path from "node:path";
import type { Desk } from "./agents/tools.js";
import { config } from "./config.js";
import type { MarketData } from "./data/market.js";
import type { TokenMarket } from "./types.js";

/**
 * Saves every token seen in a scan (one line per cycle) so strategies can be
 * replayed offline with `npm run backtest`. Roughly 3-5 MB per day.
 * Columns: see MarketRow.
 */
export type MarketRow = [
  mint: string, symbol: string, priceUsd: number, liquidityUsd: number, marketCapUsd: number,
  volM5: number, volH1: number, volH6: number, chgM5: number, chgH1: number, chgH6: number,
  buysM5: number, sellsM5: number, buysH1: number, sellsH1: number, ageMin: number, boosted: 0 | 1,
  safetyOk: 0 | 1 | null,
];

/** Tokens seen recently, still followed after they drop off the discovery feed (mint -> first seen). */
const watch = new Map<string, number>();
const FOLLOW_MS = 4 * 3_600_000;
const MAX_FOLLOW = 240;

export async function recordMarket(desk: Desk, market: MarketData) {
  const now = Date.now();
  for (const t of desk.discovered) if (!watch.has(t.mint)) watch.set(t.mint, now);
  for (const [mint, first] of watch) if (now - first > FOLLOW_MS) watch.delete(mint);
  const seen = new Set(desk.discovered.map((t) => t.mint));
  const extra = [...watch.keys()].filter((m) => !seen.has(m)).slice(-MAX_FOLLOW);
  const followed: TokenMarket[] = extra.length ? await market.getTokens(extra).catch(() => []) : [];
  const tokens = [...desk.discovered, ...followed];
  if (!tokens.length) return;
  const rows: MarketRow[] = tokens.map((t) => {
    const ok = desk.safetyOk.get(t.mint);
    return [
      t.mint, t.symbol.slice(0, 24), t.priceUsd, Math.round(t.liquidityUsd), Math.round(t.marketCapUsd),
      Math.round(t.volume.m5), Math.round(t.volume.h1), Math.round(t.volume.h6),
      t.priceChangePct.m5, t.priceChangePct.h1, t.priceChangePct.h6,
      t.txns.m5.buys, t.txns.m5.sells, t.txns.h1.buys, t.txns.h1.sells, Math.round(t.pairAgeMinutes), t.boosted ? 1 : 0,
      ok === undefined ? null : ok ? 1 : 0,
    ];
  });
  fs.mkdirSync(path.dirname(config.marketFile), { recursive: true });
  fs.appendFileSync(config.marketFile, JSON.stringify({ t: new Date().toISOString(), rows }) + "\n");
}
