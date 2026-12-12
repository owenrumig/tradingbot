import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { LiveMarketData } from "./data/live.js";
import type { MarketData } from "./data/market.js";
import { MockMarketData } from "./data/mock.js";
import { runOrchestrator } from "./agents/orchestrator.js";
import { runRules } from "./agents/rules.js";
import { Desk } from "./agents/tools.js";
import { startDashboard } from "./dashboard.js";
import { Portfolio, writeSnapshot } from "./portfolio.js";
import { dailyLossLimitHit, runMonitor } from "./risk.js";

function log(s: string) {
  const line = `[${new Date().toISOString()}] ${s}`;
  console.log(line);
  fs.mkdirSync(path.dirname(config.journalFile), { recursive: true });
  fs.appendFileSync(config.journalFile, JSON.stringify({ type: "log", time: new Date().toISOString(), msg: s }) + "\n");
}

/** Position limit scales with the account: MAX_POSITION_PCT of equity, optionally capped. */
function updatePositionLimit(equitySol: number) {
  config.maxPositionSol = Math.floor(Math.min(equitySol * (config.maxPositionPct / 100), config.maxPositionSolCap) * 1000) / 1000;
}

async function cycle(market: MarketData, portfolio: Portfolio) {
  const started = new Date().toISOString();
  await portfolio.rollDay();
  updatePositionLimit(await portfolio.equitySol());

  // 1. Deterministic exits first, regardless of what the orchestrator thinks.
  await runMonitor(portfolio, market, log);

  // 2. Orchestrator plans and delegates.
  const desk = new Desk(market, portfolio, log, config.orchestrator === "llm" ? "orchestrator" : "rules");
  const summary = config.orchestrator === "llm" ? await runOrchestrator(desk, log) : await runRules(desk);
  log(`summary: ${summary}`);

  // 3. Snapshot for the dashboard.
  const [vals, solUsd] = await Promise.all([portfolio.valuePositions(), market.solPriceUsd()]);
  const equitySol = portfolio.state.solBalance + Object.values(vals).reduce((a, v) => a + v.valueSol, 0);
  const now = new Date().toISOString();
  writeSnapshot(
    {
      time: now,
      cycleStarted: started,
      cycleSeconds: config.cycleSeconds,
      mode: { trade: config.tradeMode, data: config.dataSource, orchestrator: config.orchestrator },
      solUsd,
      equitySol,
      cashSol: portfolio.state.solBalance,
      startingSol: portfolio.state.startingSol,
      startingUsd: portfolio.state.startingUsd,
      startedAt: portfolio.state.startedAt,
      dayStartEquitySol: portfolio.state.dayStart.equitySol,
      buyingPaused: await dailyLossLimitHit(portfolio),
      limits: {
        maxPositionSol: config.maxPositionSol, maxPositionPct: config.maxPositionPct, maxOpenPositions: config.maxOpenPositions,
        maxExposurePct: config.maxPortfolioExposurePct, dailyLossLimitPct: config.dailyLossLimitPct, stopLossPct: config.stopLossPct,
        takeProfitPct: config.takeProfitPct, trailingStopPct: config.trailingStopPct, maxHoldMinutes: config.maxHoldMinutes,
        rulesMinScore: config.rulesMinScore,
      },
      positions: portfolio.openPositions().map((p) => ({
        ...p, valueSol: vals[p.mint]?.valueSol ?? 0, priceUsd: vals[p.mint]?.priceUsd ?? null,
      })),
      scan: desk.scanReport(),
      summary,
    },
    { time: now, equitySol, solUsd },
  );
  log(`equity ${equitySol.toFixed(4)} SOL ($${(equitySol * solUsd).toFixed(2)}) | cash ${portfolio.state.solBalance.toFixed(4)} | open ${portfolio.openPositions().length}`);
}

async function main() {
  if (config.tradeMode === "live") {
    throw new Error("TRADE_MODE=live is not implemented yet. Run in paper mode.");
  }
  const market: MarketData = config.dataSource === "mock" ? new MockMarketData() : new LiveMarketData();
  const portfolio = await Portfolio.open(market);
  const once = process.argv.includes("--once");
  log(`memebot starting: ${config.tradeMode} trading, data=${config.dataSource}, orchestrator=${config.orchestrator}` +
    (config.orchestrator === "llm" ? ` (${config.orchestratorModel}, workers ${config.workerModel})` : "") +
    ` | account started ${portfolio.state.startedAt.slice(0, 10)} with ${portfolio.state.startingSol} SOL` +
    (Number.isFinite(portfolio.state.startingUsd) ? ` ($${portfolio.state.startingUsd})` : ""));

  const dashboard = !once && config.dashboardPort > 0 ? startDashboard(config.dashboardPort) : null;

  let stopping = false;
  process.on("SIGINT", () => {
    if (stopping) process.exit(1);
    stopping = true;
    log("stopping after this cycle... (Ctrl-C again to quit now)");
  });

  do {
    const started = Date.now();
    try {
      await cycle(market, portfolio);
    } catch (err) {
      log(`cycle error: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    }
    if (once || stopping) break;
    const wait = Math.max(5_000, config.cycleSeconds * 1000 - (Date.now() - started));
    // Sleep in short steps so Ctrl-C is responsive.
    for (let t = 0; t < wait && !stopping; t += 500) await new Promise((r) => setTimeout(r, 500));
  } while (!stopping);
  dashboard?.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
