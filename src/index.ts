import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { LiveMarketData } from "./data/live.js";
import type { MarketData } from "./data/market.js";
import { MockMarketData } from "./data/mock.js";
import { runOrchestrator } from "./agents/orchestrator.js";
import { runRules } from "./agents/rules.js";
import { Desk } from "./agents/tools.js";
import { Portfolio } from "./portfolio.js";
import { runMonitor } from "./risk.js";

function log(s: string) {
  const line = `[${new Date().toISOString()}] ${s}`;
  console.log(line);
  fs.mkdirSync(path.dirname(config.journalFile), { recursive: true });
  fs.appendFileSync(config.journalFile, JSON.stringify({ type: "log", time: new Date().toISOString(), msg: s }) + "\n");
}

async function cycle(market: MarketData, portfolio: Portfolio) {
  await portfolio.rollDay();
  // 1. Deterministic exits first, regardless of what the orchestrator thinks.
  await runMonitor(portfolio, market, log);
  // 2. Orchestrator plans and delegates.
  const desk = new Desk(market, portfolio, log, config.orchestrator === "llm" ? "orchestrator" : "rules");
  const summary = config.orchestrator === "llm" ? await runOrchestrator(desk, log) : await runRules(desk);
  log(`summary: ${summary}`);
  const equity = await portfolio.equitySol();
  log(`equity ${equity.toFixed(4)} SOL | cash ${portfolio.state.solBalance.toFixed(4)} | open ${portfolio.openPositions().length}`);
}

async function main() {
  if (config.tradeMode === "live") {
    throw new Error("TRADE_MODE=live is not implemented yet. Run in paper mode.");
  }
  const market: MarketData = config.dataSource === "mock" ? new MockMarketData() : new LiveMarketData();
  const portfolio = new Portfolio(market);
  const once = process.argv.includes("--once");
  log(`memebot starting: ${config.tradeMode} trading, data=${config.dataSource}, orchestrator=${config.orchestrator}` +
    (config.orchestrator === "llm" ? ` (${config.orchestratorModel}, workers ${config.workerModel})` : ""));

  let stopping = false;
  process.on("SIGINT", () => { stopping = true; log("stopping after this cycle..."); });

  do {
    const started = Date.now();
    try {
      await cycle(market, portfolio);
    } catch (err) {
      log(`cycle error: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    }
    if (once || stopping) break;
    const wait = Math.max(5_000, config.cycleSeconds * 1000 - (Date.now() - started));
    await new Promise((r) => setTimeout(r, wait));
  } while (!stopping);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
