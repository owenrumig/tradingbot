import "dotenv/config";

function num(name: string, fallback: number): number {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Config ${name} must be a number, got "${v}"`);
  return n;
}

function str<T extends string>(name: string, fallback: T): T {
  return ((process.env[name] ?? "") || fallback) as T;
}

export const config = {
  // --- mode ---
  tradeMode: str<"paper" | "live">("TRADE_MODE", "paper"),
  dataSource: str<"live" | "mock">("DATA_SOURCE", "live"),
  orchestrator: str<"llm" | "rules">("ORCHESTRATOR", "rules"),
  cycleSeconds: num("CYCLE_SECONDS", 60),

  // --- rules orchestrator (free, no API) ---
  rulesMinScore: num("RULES_MIN_SCORE", 60),
  rulesMaxBuysPerCycle: num("RULES_MAX_BUYS_PER_CYCLE", 2),

  // --- models (only used when ORCHESTRATOR=llm; needs a paid Claude API account) ---
  orchestratorModel: str("ORCHESTRATOR_MODEL", "claude-opus-5-5"),
  workerModel: str("WORKER_MODEL", "claude-opus-5-5"),
  orchestratorEffort: str<"low" | "medium" | "high" | "xhigh" | "max">("ORCHESTRATOR_EFFORT", "high"),
  workerEffort: str<"low" | "medium" | "high" | "xhigh" | "max">("WORKER_EFFORT", "low"),
  maxToolIterations: num("MAX_TOOL_ITERATIONS", 15),

  // --- paper account ---
  startingUsd: num("STARTING_USD", 100), // converted to SOL at the live price when the account is created
  solPriceUsdFallback: num("SOL_PRICE_USD", 150),

  // --- hard risk limits (enforced in code; the LLM cannot override) ---
  maxPositionPct: num("MAX_POSITION_PCT", 10), // of current equity
  maxPositionSolCap: num("MAX_POSITION_SOL", Infinity), // optional absolute cap
  /** Set each cycle from equity: min(equity * MAX_POSITION_PCT, MAX_POSITION_SOL). */
  maxPositionSol: 0,
  maxOpenPositions: num("MAX_OPEN_POSITIONS", 5),
  maxPortfolioExposurePct: num("MAX_EXPOSURE_PCT", 50),
  dailyLossLimitPct: num("DAILY_LOSS_LIMIT_PCT", 15),
  stopLossPct: num("STOP_LOSS_PCT", 25),
  takeProfitPct: num("TAKE_PROFIT_PCT", 100),
  trailingStopPct: num("TRAILING_STOP_PCT", 30),
  maxHoldMinutes: num("MAX_HOLD_MINUTES", 240),
  monitorSeconds: num("MONITOR_SECONDS", 15), // how often open positions are checked against the stops
  lossStreakLimit: num("LOSS_STREAK_LIMIT", 3), // consecutive losing exits before buying pauses
  lossStreakPauseMinutes: num("LOSS_STREAK_PAUSE_MINUTES", 180),
  recordMarket: str<"on" | "off">("RECORD_MARKET", "on"), // save every scan for npm run backtest
  slippageBps: num("SLIPPAGE_BPS", 300),
  maxPriceImpactPct: num("MAX_PRICE_IMPACT_PCT", 3),

  // --- safety filters for candidates ---
  minLiquidityUsd: num("MIN_LIQUIDITY_USD", 20_000),
  minVolume1hUsd: num("MIN_VOLUME_1H_USD", 10_000),
  minPairAgeMinutes: num("MIN_PAIR_AGE_MINUTES", 15),
  maxPairAgeHours: num("MAX_PAIR_AGE_HOURS", 72),
  maxRugScore: num("MAX_RUG_SCORE", 1000), // RugCheck raw score: lower is safer
  maxCandidates: num("MAX_CANDIDATES", 8),

  // --- endpoints ---
  dexscreenerBase: str("DEXSCREENER_BASE", "https://api.dexscreener.com"),
  rugcheckBase: str("RUGCHECK_BASE", "https://api.rugcheck.xyz"),
  jupiterBase: str("JUPITER_BASE", "https://lite-api.jup.ag"),

  dashboardPort: num("DASHBOARD_PORT", 8787), // 0 disables the dashboard
  stateFile: str("STATE_FILE", "data/state.json"),
  snapshotFile: str("SNAPSHOT_FILE", "data/snapshot.json"),
  equityFile: str("EQUITY_FILE", "data/equity.jsonl"),
  marketFile: str("MARKET_FILE", "data/market.jsonl"),
  journalFile: str("JOURNAL_FILE", "data/journal.jsonl"),
};

export const SOL_MINT = "So11111111111111111111111111111111111111112";
export const LAMPORTS_PER_SOL = 1_000_000_000;
