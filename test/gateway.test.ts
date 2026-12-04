import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Store } from "../src/lib/store.js";
import { HcsAudit } from "../src/audit/hcs.js";
import { Gateway } from "../src/gateway/gateway.js";
import { DryRunExecutor } from "../src/gateway/executors.js";
import { DEFAULT_POLICY, type Policy } from "../src/policy/types.js";

function makeGateway(): { gateway: Gateway; store: Store } {
  const store = new Store(mkdtempSync(join(tmpdir(), "payguard-test-")));
  const policy: Policy = {
    ...structuredClone(DEFAULT_POLICY),
    counterpartyAllowlist: ["0.0.1111"],
  };
  store.setPolicy(policy, "test");
  return { gateway: new Gateway(store, new HcsAudit(null, ""), [new DryRunExecutor()]), store };
}

const pay = (amount: string, counterparty = "0.0.1111") => ({
  kind: "hbar_transfer" as const,
  asset: "HBAR",
  amount,
  counterparty,
  rationale: "test",
});

describe("Gateway", () => {
  it("executes an in-policy intent immediately", async () => {
    const { gateway } = makeGateway();
    const rec = await gateway.propose(pay("1"));
    expect(rec.status).toBe("executed");
    expect(rec.txId).toContain("dry-run");
  });

  it("parks an over-threshold intent and executes only after human approval", async () => {
    const { gateway, store } = makeGateway();
    const rec = await gateway.propose(pay("25"));
    expect(rec.status).toBe("escalated_pending_human");
    expect(store.pendingHuman()).toHaveLength(1);
    const done = await gateway.humanApprove(rec.intent.id);
    expect(done.status).toBe("executed");
    expect(store.pendingHuman()).toHaveLength(0);
  });

  it("human rejection is terminal", async () => {
    const { gateway } = makeGateway();
    const rec = await gateway.propose(pay("25"));
    const done = await gateway.humanReject(rec.intent.id);
    expect(done.status).toBe("human_rejected");
    await expect(gateway.humanApprove(rec.intent.id)).rejects.toThrow();
  });

  it("re-checks hard caps at approval time: daily budget consumed while parked blocks execution", async () => {
    const { gateway } = makeGateway();
    const parked = await gateway.propose(pay("25")); // escalates (threshold 10)
    // While it is parked, other approved spend eats the daily cap (100).
    for (const amt of ["30", "30", "20"]) {
      const r = await gateway.propose(pay(amt));
      if (r.status === "escalated_pending_human") await gateway.humanApprove(r.intent.id);
    }
    // spent = 80; parked 25 would take the day to 105 > 100 -> recheck must reject.
    const done = await gateway.humanApprove(parked.intent.id);
    expect(done.status).toBe("rejected");
  });

  it("kill switch flipped while parked blocks execution at approval time", async () => {
    const { gateway, store } = makeGateway();
    const parked = await gateway.propose(pay("25"));
    store.setPolicy({ ...store.policy, killSwitch: true }, "emergency stop");
    const done = await gateway.humanApprove(parked.intent.id);
    expect(done.status).toBe("rejected");
  });

  it("writes a full audit trail for the escalation lifecycle", async () => {
    const { gateway, store } = makeGateway();
    const rec = await gateway.propose(pay("25"));
    await gateway.humanApprove(rec.intent.id);
    const types = store.auditTrail().map((e) => e.type);
    expect(types).toContain("intent_proposed");
    expect(types).toContain("decision");
    expect(types).toContain("human_approved");
    expect(types).toContain("executed");
  });
});
