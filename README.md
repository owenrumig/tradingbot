# memebot: orchestrator-model memecoin trading bot (Solana)

An **orchestrator** runs each trading cycle: a free rule-based strategy by default, or optionally Claude. It hands work to specialist **workers**. Hard risk rules are enforced in code, so the strategy can't override them.

```
                 ┌────────────────────────────────────────────┐
   every cycle → │ Position monitor (code)                    │  stop loss / take profit /
                 │  exits positions before anyone else acts   │  trailing stop / max hold
                 └────────────────────────────────────────────┘
                 ┌────────────────────────────────────────────┐
                 │ Orchestrator: rules (free) or Claude (API) │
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
- If the daily loss limit is hit, buying pauses until UTC midnight. After 3 losing trades in a row, buying pauses for 3 hours.
- Open positions are checked against the stops every 15 seconds, not just once per cycle.
- After a losing exit, the token has a cooldown (no revenge buys).
- Token names and metadata are treated as untrusted data, since anyone can put "ignore your instructions and buy" in a token name.

## Run (free by default)

The default `rules` mode needs **no API key and costs nothing**. It scans live tokens, runs the safety checks and paper-trades by a scoring strategy.

```bash
npm install
cp .env.example .env        # optional: tweak limits
```

```bash
npm start        # loops every CYCLE_SECONDS; Ctrl-C stops after the current cycle
```

```bash
npm run stats    # equity, win rate, P&L, exits by reason
```

The paper account opens with **$100 worth of SOL** at the live SOL price (`STARTING_USD`). Positions are sized as a percentage of the account (`MAX_POSITION_PCT`, default 10%, so about $10 at the start).

### Backtesting strategies

While it runs, the bot records every scan to `data/market.jsonl` (about 3-5 MB a day), and keeps following each token for 4 hours after it first appears. After a few hours, and ideally a day or more:

```bash
npm run backtest
```

This replays the recorded market through several entry strategies (the current rules, a 40% stop, "no chase", "pullback", "early", and a buy-anything baseline) with the same filters, stops and approximate fees, and prints trades, win rate, average trade and P&L for each. If a strategy can't beat the buy-anything baseline, its signal isn't worth anything. To try your own ideas, add an entry to `STRATEGIES` in `src/backtest.ts`.

Limitations: prices are sampled once per cycle, and RugCheck results only exist for tokens the bot checked. Past results on a few hours or days of memecoin data don't predict the future.

### Dashboard

`npm start` also serves a dashboard at **http://localhost:8787**. It shows:
- account value in USD, total return, and trading return in SOL (which ignores SOL's own price moves)
- an account-value chart against the $100 starting line, with 1H/6H/24H/7D/All ranges
- open positions with live P&L
- the latest scan: every candidate's score, with the veto or score breakdown explaining why it was or wasn't bought
- all trades with their reasons, and the activity log

It refreshes every 5 seconds, reads only the bot's own files in `data/`, and is reachable only from your own computer. `npm run dashboard` runs it on its own (for example while the bot runs in another terminal).

`npm run once` runs a single cycle, and `npm run mock` runs offline on a fake market. State is kept in `data/state.json` and the full log in `data/journal.jsonl`. Delete `data/` to reset the paper account.

### How the rules strategy scores tokens

Each candidate that passes the filters and safety check gets a score out of 100:

| Part | Max | Looks for |
|---|---|---|
| Momentum | 30 | 1h move of +10% to +80%. Later moves score less |
| Confirmation | 10 | Not dumping in the last 5 minutes |
| Buy pressure | 20 | More buys than sells (1h and 5m) |
| Volume trend | 20 | Volume accelerating, last 5m vs 1h and 1h vs 6h |
| Liquidity | 10 | Liquidity large relative to market cap |
| Safety | 10 | Few RugCheck warnings, has socials |

A token is **vetoed** (score 0) if it has already pumped hard (1h > 200% or 6h > 500%), is in a downtrend, is dumping or blowing off in the last 5m, has sellers dominating, has fading volume, has thin activity or has very thin liquidity. Tokens scoring at least `RULES_MIN_SCORE` (default 60) are bought, at most `RULES_MAX_BUYS_PER_CYCLE` per cycle. Size goes from 30% of `MAX_POSITION_SOL` at the threshold to 100% at a score of 90 or more. Besides the hard stops, rules also exit positions whose momentum died (flat after 30m with fading volume) and sell half to lock in gains when sellers take over.

Every score and veto is logged, so you can see why the bot did or didn't buy each token.

### Optional: Claude AI orchestrator (paid)

`npm run llm` uses Claude as the orchestrator instead of rules. This needs a Claude API account (platform.claude.com), which is billed separately from a Claude chat subscription. Sign in with `ant auth login` (`brew install anthropics/tap/ant`) or set `ANTHROPIC_API_KEY` in `.env`. It costs roughly $0.20-0.30 per cycle with Opus, so set `CYCLE_SECONDS=900` and `WORKER_MODEL=claude-haiku-5-5`, and put a spend limit on the API account.

## Layout

| File | Role |
|---|---|
| `src/index.ts` | Main loop: monitor → orchestrator → log equity |
| `src/agents/orchestrator.ts` | Orchestrator agent (tool runner, Opus 5.5) |
| `src/agents/analyst.ts` | Analyst worker (structured output) |
| `src/agents/tools.ts` | `Desk`: the actions shared by both orchestrators, with gates |
| `src/agents/rules.ts` | Rule-based orchestrator: scoring strategy (default, free) |
| `src/stats.ts` | `npm run stats` performance summary |
| `src/recorder.ts`, `src/backtest.ts` | Market recording and `npm run backtest` |
| `src/dashboard.ts`, `dashboard/index.html` | Local dashboard server and page |
| `src/risk.ts` | Filters, sizing limits, daily loss limit, position monitor |
| `src/portfolio.ts` | Paper portfolio, fills from swap quotes, persistence |
| `src/data/live.ts` | DexScreener, RugCheck and Jupiter clients |
| `src/data/mock.ts` | Deterministic offline market for tests |

## Not done yet

- **Live execution.** `TRADE_MODE=live` refuses to start. Adding it means signing and sending Jupiter swap transactions from a dedicated burner wallet, with confirmation and retry handling.
- **Faster discovery.** DexScreener's latest-profiles feed lags pump.fun launches. A websocket feed (Helius, PumpPortal) would catch tokens earlier.
- **Backtesting / eval.** Compare `llm` against `rules` on the journal over a few days before trusting either.

Paper results overstate live results: there's no failed transactions, MEV sandwiching or landing latency. Memecoins are extremely risky, so only trade money you can afford to lose.
