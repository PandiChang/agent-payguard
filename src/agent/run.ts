import { buildRuntime } from "../lib/factory.js";
import { fetchSauceQuote } from "./priceFeed.js";
import { decide, freshState, DEFAULT_STRATEGY } from "./strategy.js";

/**
 * Agent decision loop. Each tick: read the live price, let the rule-based
 * strategy decide, record the reasoning in the audit trail (including
 * no-trade ticks — a decision *not* to act is still a decision), and hand
 * any proposed intent to the Payguard gateway. The loop never signs
 * anything itself; only the gateway can execute, and only within policy.
 *
 * Usage: npm run agent -- [ticks] [intervalSeconds]
 */
async function main(): Promise<void> {
  const ticks = Number(process.argv[2] ?? "5");
  const intervalSec = Number(process.argv[3] ?? "10");
  const { store, gateway } = buildRuntime();
  const state = freshState();
  const strategyCfg = { ...DEFAULT_STRATEGY };

  // The swap venue must be allowlisted in policy or the gate will (quite
  // correctly) reject every strategy intent. Surface that in the log.
  if (!store.policy.counterpartyAllowlist.includes(strategyCfg.venueAccount)) {
    console.log(`[agent] NOTE: venue ${strategyCfg.venueAccount} is not in the policy allowlist — the gate will reject swap intents until the owner allowlists it.`);
  }

  for (let i = 0; i < ticks; i++) {
    try {
      const quote = await fetchSauceQuote();
      const outcome = decide(state, strategyCfg, quote);
      const noteEvent = store.appendAudit({ type: "agent_note", payload: { tick: i + 1, note: outcome.note, quote } });
      await gateway.publishAppended(noteEvent);
      console.log(`[agent] tick ${i + 1}: ${outcome.note}`);
      if (outcome.intent) {
        const rec = await gateway.propose(outcome.intent);
        console.log(`[agent] intent ${rec.intent.id} -> ${rec.decision.verdict} (${rec.status})${rec.txId ? ` tx ${rec.txId}` : ""}`);
      }
    } catch (err) {
      console.error(`[agent] tick ${i + 1} failed:`, err instanceof Error ? err.message : err);
    }
    if (i < ticks - 1) await new Promise((r) => setTimeout(r, intervalSec * 1000));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
