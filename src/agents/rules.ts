import { config } from "../config.js";
import type { Desk } from "./tools.js";

/**
 * Rule-based orchestrator: no LLM. Useful as a baseline to compare the LLM against,
 * and for testing the pipeline without API calls.
 */
export async function runRules(desk: Desk): Promise<string> {
  const { candidates } = await desk.scan();
  const picks = candidates
    .filter((c) => c.buy_sell_ratio_1h >= 1.2 && c.chg_1h > 5 && c.chg_1h < 150 && c.chg_5m > -5)
    .sort((a, b) => b.vol_1h_usd - a.vol_1h_usd)
    .slice(0, 2);
  for (const p of picks) {
    await desk.buy(p.mint, config.maxPositionSol / 2, `rules: momentum ${p.chg_1h}% 1h, buy/sell ${p.buy_sell_ratio_1h}`);
  }
  return desk.actions.length ? `rules: ${desk.actions.join("; ")}` : "rules: no setups";
}
