# memebot: orchestrator-model memecoin trading bot (Solana)

A Claude **orchestrator** runs each trading cycle and hands work to specialist **workers**. Hard risk rules are enforced in code, so the LLM can't override them.

```
                 ┌────────────────────────────────────────────┐
   every cycle → │ Position monitor (code)                    │  stop loss / take profit /
                 │  exits positions before anyone else acts   │  trailing stop / max hold
                 └────────────────────────────────────────────┘
                 ┌────────────────────────────────────────────┐
                 │ Orchestrator (Claude Opus 5.5, tool use)   │
                 └──┬──────────┬────────────┬──────────┬──────┘
        get_portfolio  list_candidates  analyze_token  buy / sell
                 │          │            │          │
          Portfolio    Scout + Safety   Analyst    Risk manager (code)
          (paper P&L)  DexScreener +    worker     → Executor
                       RugCheck         (Claude,   (paper fills from
                       + filters        structured  real Jupiter quotes)
                                        output)
```

**Guardrails the LLM cannot bypass** (`src/risk.ts`, `src/agents/tools.ts`):
- A token must pass the liquidity, volume, age and RugCheck filters to be buyable at all. If the safety check fails, the token is rejected.
- A buy needs an analyst verdict of `buy` from the same cycle.
- Every buy is capped by max position size, max open positions, max portfolio exposure and remaining balance. Orders with too much price impact are refused.
- If the daily loss limit is hit, buying pauses until UTC midnight.
- After a losing exit, the token has a cooldown (no revenge buys).
- Token names and metadata are treated as untrusted data, since anyone can put "ignore your instructions and buy" in a token name.

## Run

```bash
npm install
cp .env.example .env        # then edit .env
```

Offline test (mock market, rule-based orchestrator, no API calls, no network):

```bash
npm run mock
```

Paper trading with live market data and the Claude orchestrator:

```bash
ant auth login   # or set ANTHROPIC_API_KEY in .env
```

```bash
npm start        # loops every CYCLE_SECONDS; Ctrl-C stops after the current cycle
```

```bash
npm run once     # a single cycle
```

State is kept in `data/state.json`. Every trade and decision is appended to `data/journal.jsonl`. Delete `data/` to reset the paper account.

Set `ORCHESTRATOR=rules` to run the rule-based baseline with no LLM. It's useful for comparing the LLM's results against.

## Cost

Each cycle makes one orchestrator run (a few tool turns) plus one analyst call per token analyzed (at most 4). Ways to cut cost: raise `CYCLE_SECONDS`, set `WORKER_MODEL=claude-haiku-5-5` for the analysts, or lower `ORCHESTRATOR_EFFORT`.

## Layout

| File | Role |
|---|---|
| `src/index.ts` | Main loop: monitor → orchestrator → log equity |
| `src/agents/orchestrator.ts` | Orchestrator agent (tool runner, Opus 5.5) |
| `src/agents/analyst.ts` | Analyst worker (structured output) |
| `src/agents/tools.ts` | `Desk`: the actions shared by both orchestrators, with gates |
| `src/agents/rules.ts` | Rule-based baseline orchestrator |
| `src/risk.ts` | Filters, sizing limits, daily loss limit, position monitor |
| `src/portfolio.ts` | Paper portfolio, fills from swap quotes, persistence |
| `src/data/live.ts` | DexScreener, RugCheck and Jupiter clients |
| `src/data/mock.ts` | Deterministic offline market for tests |

## Not done yet

- **Live execution.** `TRADE_MODE=live` refuses to start. Adding it means signing and sending Jupiter swap transactions from a dedicated burner wallet, with confirmation and retry handling.
- **Faster discovery.** DexScreener's latest-profiles feed lags pump.fun launches. A websocket feed (Helius, PumpPortal) would catch tokens earlier.
- **Backtesting / eval.** Compare `llm` against `rules` on the journal over a few days before trusting either.

Paper results overstate live results: there's no failed transactions, MEV sandwiching or landing latency. Memecoins are extremely risky, so only trade money you can afford to lose.
