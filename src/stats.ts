import { config } from "./config.js";
import { LiveMarketData } from "./data/live.js";
import { MockMarketData } from "./data/mock.js";
import { Portfolio } from "./portfolio.js";

/** Performance summary of the paper account: `npm run stats`. */
const market = config.dataSource === "mock" ? new MockMarketData() : new LiveMarketData();
const p = await Portfolio.open(market);
const trades = p.state.trades;
const sells = trades.filter((t) => t.side === "sell");
const realized = sells.reduce((a, t) => a + (t.pnlSol ?? 0), 0);
const wins = sells.filter((t) => (t.pnlSol ?? 0) > 0);
const losses = sells.filter((t) => (t.pnlSol ?? 0) <= 0);
const equity = await p.equitySol().catch(() => NaN);
const f = (n: number) => (n >= 0 ? "+" : "") + n.toFixed(4);

const start = p.state.startingSol;
const solUsd = await market.solPriceUsd();
console.log(`Paper account (started ${p.state.startedAt.slice(0, 10)} with ${start} SOL${Number.isFinite(p.state.startingUsd) ? ` = $${p.state.startingUsd}` : ""})`);
console.log(`  equity now        ${Number.isNaN(equity) ? "unavailable (no market data)" : `${equity.toFixed(4)} SOL ($${(equity * solUsd).toFixed(2)}), ${f(((equity - start) / start) * 100).slice(0, -2)}% in SOL`}`);
console.log(`  cash              ${p.state.solBalance.toFixed(4)} SOL`);
console.log(`  open positions    ${p.openPositions().length}`);
console.log(`  buys / sells      ${trades.length - sells.length} / ${sells.length}`);
console.log(`  realized P&L      ${f(realized)} SOL`);
if (sells.length) {
  const avg = (xs: typeof sells) => (xs.length ? xs.reduce((a, t) => a + (t.pnlSol ?? 0), 0) / xs.length : 0);
  console.log(`  win rate          ${((wins.length / sells.length) * 100).toFixed(0)}% (${wins.length}W / ${losses.length}L)`);
  console.log(`  avg win / loss    ${f(avg(wins))} / ${f(avg(losses))} SOL`);
  const withPeak = sells.filter((t) => t.peakPct !== undefined);
  if (withPeak.length) {
    const avgPeak = withPeak.reduce((a, t) => a + (t.peakPct ?? 0), 0) / withPeak.length;
    const avgHeld = withPeak.reduce((a, t) => a + (t.heldMinutes ?? 0), 0) / withPeak.length;
    const neverUp = withPeak.filter((t) => (t.peakPct ?? 0) < 5).length;
    console.log(`  avg best gain     +${avgPeak.toFixed(1)}% while held (before exit)`);
    console.log(`  never went +5%    ${neverUp} of ${withPeak.length} exits`);
    console.log(`  avg hold          ${avgHeld.toFixed(0)} min`);
  }
  const exitReasons = new Map<string, number>();
  for (const t of sells) {
    const k = t.reason.replace(/\s*\(.*$/, "");
    exitReasons.set(k, (exitReasons.get(k) ?? 0) + 1);
  }
  console.log(`  exits by reason:`);
  for (const [k, n] of [...exitReasons].sort((a, b) => b[1] - a[1])) console.log(`    ${n}x ${k}`);
}
console.log(`(trades kept in state: last ${trades.length}; full history in ${config.journalFile})`);
