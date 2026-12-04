import { randomUUID } from "node:crypto";
import { evaluateIntent } from "../policy/engine.js";
import type { Intent, Policy } from "../policy/types.js";
import type { Store, IntentRecord, AuditEvent } from "../lib/store.js";
import type { HcsAudit } from "../audit/hcs.js";
import type { Executor } from "./executors.js";

/**
 * The Payguard gateway: the single choke point between the agent and the
 * money. Flow for every intent:
 *
 *   propose -> audit(intent) -> policy decision -> audit(decision) ->
 *     APPROVE  -> execute -> audit(result)
 *     ESCALATE -> park; a human approves/rejects in the console ->
 *                 on approve, hard caps are RE-CHECKED against the
 *                 current ledger before executing (limits may have been
 *                 consumed while the intent was parked)
 *     REJECT   -> terminal, never executes
 */
export class Gateway {
  constructor(
    private store: Store,
    private audit: HcsAudit,
    private executors: Executor[],
  ) {}

  private async log(type: Parameters<Store["appendAudit"]>[0]["type"], intentId: string | undefined, payload: Record<string, unknown>): Promise<void> {
    const event = this.store.appendAudit({ type, intentId, payload });
    await this.publishAppended(event);
  }

  /** Publish an event that was appended to the store outside the gateway
   *  (agent notes, console policy edits) so the on-chain trail stays
   *  complete, and stamp its HCS sequence number back into the store. */
  async publishAppended(event: AuditEvent): Promise<void> {
    const seq = await this.audit.publish(event);
    if (seq !== undefined) {
      event.hcsSequence = seq;
      this.store.touch();
    }
  }

  async propose(input: Omit<Intent, "id" | "createdAt"> & { id?: string }): Promise<IntentRecord> {
    const intent: Intent = {
      ...input,
      id: input.id ?? randomUUID(),
      createdAt: new Date().toISOString(),
    };
    await this.log("intent_proposed", intent.id, { intent });
    const decision = evaluateIntent(this.store.policy, intent, { spentToday: this.store.spentToday() });
    await this.log("decision", intent.id, { decision });

    const base: IntentRecord = {
      intent,
      decision,
      status: "rejected",
      updatedAt: new Date().toISOString(),
    };
    if (decision.verdict === "REJECT") {
      base.status = "rejected";
      this.store.addRecord(base);
      return base;
    }
    if (decision.verdict === "ESCALATE") {
      base.status = "escalated_pending_human";
      this.store.addRecord(base);
      return base;
    }
    base.status = "approved_pending_execution";
    this.store.addRecord(base);
    return this.executeRecord(base);
  }

  async humanApprove(id: string, note = ""): Promise<IntentRecord> {
    const rec = this.store.getRecord(id);
    if (!rec) throw new Error(`unknown intent ${id}`);
    if (rec.status !== "escalated_pending_human") throw new Error(`intent ${id} is not awaiting a human (status ${rec.status})`);
    await this.log("human_approved", id, { note });

    // Re-check hard caps with the threshold rule neutralised: a parked
    // intent must not execute if the world changed underneath it.
    const hardened: Policy = structuredClone(this.store.policy);
    hardened.approvalThreshold[rec.intent.asset] = "1000000000000"; // neutralise the threshold rule only
    const recheck = evaluateIntent(hardened, rec.intent, { spentToday: this.store.spentToday() });
    if (recheck.verdict !== "APPROVE") {
      await this.log("decision", id, { decision: recheck, phase: "post-approval-recheck" });
      return this.store.updateRecord(id, { status: "rejected", humanNote: note });
    }
    const updated = this.store.updateRecord(id, { status: "approved_pending_execution", humanNote: note });
    return this.executeRecord(updated);
  }

  async humanReject(id: string, note = ""): Promise<IntentRecord> {
    const rec = this.store.getRecord(id);
    if (!rec) throw new Error(`unknown intent ${id}`);
    if (rec.status !== "escalated_pending_human") throw new Error(`intent ${id} is not awaiting a human (status ${rec.status})`);
    await this.log("human_rejected", id, { note });
    return this.store.updateRecord(id, { status: "human_rejected", humanNote: note });
  }

  private async executeRecord(rec: IntentRecord): Promise<IntentRecord> {
    const executor = this.executors.find((e) => e.supports(rec.intent));
    if (!executor) {
      await this.log("execution_failed", rec.intent.id, { error: "no executor supports this intent" });
      return this.store.updateRecord(rec.intent.id, { status: "execution_failed" });
    }
    try {
      const result = await executor.execute(rec.intent);
      await this.log("executed", rec.intent.id, { executor: executor.name, txId: result.txId, detail: result.detail ?? {} });
      return this.store.updateRecord(rec.intent.id, { status: "executed", txId: result.txId });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.log("execution_failed", rec.intent.id, { executor: executor.name, error: message });
      return this.store.updateRecord(rec.intent.id, { status: "execution_failed" });
    }
  }
}
