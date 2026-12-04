import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/lib/store.js";
import { HcsAudit } from "../src/audit/hcs.js";
import { Gateway } from "../src/gateway/gateway.js";
import { DryRunExecutor } from "../src/gateway/executors.js";
import { buildRuntime } from "../src/lib/factory.js";
import { DEFAULT_POLICY, type Policy } from "../src/policy/types.js";

/**
 * The Payguard story in four acts, runnable end-to-end:
 *   1. a small in-policy payment executes immediately;
 *   2. a larger payment is parked until a human approves it, then executes;
 *   3. a payment to a non-allowlisted account is rejected outright;
 *   4. a strategy-style swap intent inside the caps executes.
 *
 * Default mode is an isolated dry-run sandbox (no keys, no network).
 * `npm run demo -- --live` runs the same script against the real runtime
 * from .env (testnet accounts + executors).
 */

const COUNTERPARTY = "0.0.8000001"; // demo payee (sandbox) / replaced by env in live mode
const VENUE = "0.0.1414040"; // SaucerSwap V2 SwapRouter, testnet

async function main(): Promise<void> {
  const live = process.argv.includes("--live");
  let gateway: Gateway;
  let store: Store;
  let counterparty = COUNTERPARTY;

  if (live) {
    const rt = buildRuntime();
    gateway = rt.gateway;
    store = rt.store;
    counterparty = rt.cfg.counterpartyAccountId || COUNTERPARTY;
    console.log(`[demo] LIVE mode — agent ${rt.cfg.agentAccountId}, dryRun=${rt.cfg.dryRun}`);
  } else {
    const dir = mkdtempSync(join(tmpdir(), "payguard-demo-"));
    store = new Store(dir);
    const policy: Policy = {
      ...structuredClone(DEFAULT_POLICY),
      counterpartyAllowlist: [COUNTERPARTY, VENUE],
    };
    store.setPolicy(policy, "demo sandbox policy");
    gateway = new Gateway(store, new HcsAudit(null, ""), [new DryRunExecutor()]);
    console.log(`[demo] sandbox mode — state in ${dir}`);
  }

  const show = (label: string, rec: Awaited<ReturnType<Gateway["propose"]>>) =>
    console.log(`[demo] ${label}: verdict=${rec.decision.verdict} status=${rec.status}${rec.txId ? ` tx=${rec.txId}` : ""} reasons=${rec.decision.reasons.join(",")}`);

  // Act 1 — small payment, auto-approved.
  const act1 = await gateway.propose({
    kind: "service_payment",
    asset: "HBAR",
    amount: "1.5",
    counterparty,
    rationale: "Paying for this tick's market-data pull (my own operating input).",
  });
  show("act1 small payment", act1);

  // Act 2 — above the approval threshold: parked, then a human approves.
  const act2 = await gateway.propose({
    kind: "hbar_transfer",
    asset: "HBAR",
    amount: "25",
    counterparty,
    rationale: "Rebalancing float to the demo counterparty ahead of the DCA window.",
  });
  show("act2 large payment (pre-human)", act2);
  if (act2.status === "escalated_pending_human") {
    const approved = await gateway.humanApprove(act2.intent.id, "demo: owner approved in console");
    show("act2 large payment (post-human)", approved);
  }

  // Act 3 — unknown counterparty: hard reject, no human can save it.
  const act3 = await gateway.propose({
    kind: "hbar_transfer",
    asset: "HBAR",
    amount: "1",
    counterparty: "0.0.9999999",
    rationale: "An unverified account asked for a 'refund'. Not on my allowlist.",
  });
  show("act3 stranger payment", act3);

  // Act 4 — a strategy swap inside the caps.
  const act4 = await gateway.propose({
    kind: "swap",
    asset: "HBAR",
    amount: "2",
    counterparty: VENUE,
    receiveAsset: "0.0.1183558",
    rationale: "Smart DCA dip-buy: SAUCE -3.4% vs baseline; one tranche, min-out set from the live pool quote.",
    meta: { strategy: "smart-dca-dip-buy", minReceiveUnits: "75000000", rate: 38.4 },
  });
  show("act4 dca swap", act4);

  console.log(`[demo] audit events recorded: ${store.auditTrail().length}; spent today: ${JSON.stringify(store.spentToday())}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
