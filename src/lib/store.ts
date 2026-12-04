import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { parseAmount } from "../policy/engine.js";
import { DEFAULT_POLICY, type Intent, type Policy, type PolicyDecision } from "../policy/types.js";

/**
 * Local state for the gateway: the policy, every intent ever proposed,
 * its decision, its lifecycle status and (when executed) the Hedera
 * transaction id. Persisted as a single JSON file with atomic replace.
 * This is the demo-grade store; the on-chain source of truth for money
 * movement is the Mirror Node, and for decisions it is the HCS topic.
 */

export type IntentStatus =
  | "approved_pending_execution"
  | "escalated_pending_human"
  | "rejected"
  | "executed"
  | "execution_failed"
  | "human_rejected";

export interface IntentRecord {
  intent: Intent;
  decision: PolicyDecision;
  status: IntentStatus;
  txId?: string;
  humanNote?: string;
  updatedAt: string;
}

export interface AuditEvent {
  seq: number;
  at: string;
  type:
    | "intent_proposed"
    | "decision"
    | "human_approved"
    | "human_rejected"
    | "executed"
    | "execution_failed"
    | "policy_updated"
    | "agent_note";
  intentId?: string;
  payload: Record<string, unknown>;
  /** HCS sequence number once mirrored on-chain; absent while local-only. */
  hcsSequence?: number;
}

interface StateFile {
  policy: Policy;
  records: Record<string, IntentRecord>;
  audit: AuditEvent[];
}

const EMPTY: StateFile = { policy: structuredClone(DEFAULT_POLICY), records: {}, audit: [] };

export class Store {
  private file: string;
  private state: StateFile;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.file = join(dataDir, "state.json");
    if (existsSync(this.file)) {
      this.state = { ...structuredClone(EMPTY), ...(JSON.parse(readFileSync(this.file, "utf8")) as StateFile) };
    } else {
      this.state = structuredClone(EMPTY);
      this.persist();
    }
  }

  private persist(): void {
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    renameSync(tmp, this.file);
  }

  /** Re-persist current state (e.g. after an HCS sequence number lands). */
  touch(): void {
    this.persist();
  }

  get policy(): Policy {
    return this.state.policy;
  }

  setPolicy(policy: Policy, note?: string): void {
    this.state.policy = policy;
    this.appendAudit({ type: "policy_updated", payload: { note: note ?? "" } });
    this.persist();
  }

  addRecord(record: IntentRecord): void {
    this.state.records[record.intent.id] = record;
    this.persist();
  }

  updateRecord(id: string, patch: Partial<IntentRecord>): IntentRecord {
    const rec = this.state.records[id];
    if (!rec) throw new Error(`unknown intent ${id}`);
    Object.assign(rec, patch, { updatedAt: new Date().toISOString() });
    this.persist();
    return rec;
  }

  getRecord(id: string): IntentRecord | undefined {
    return this.state.records[id];
  }

  allRecords(): IntentRecord[] {
    return Object.values(this.state.records).sort((a, b) => a.intent.createdAt.localeCompare(b.intent.createdAt));
  }

  pendingHuman(): IntentRecord[] {
    return this.allRecords().filter((r) => r.status === "escalated_pending_human");
  }

  appendAudit(event: Omit<AuditEvent, "seq" | "at"> & { at?: string }): AuditEvent {
    const full: AuditEvent = {
      seq: this.state.audit.length + 1,
      at: event.at ?? new Date().toISOString(),
      type: event.type,
      intentId: event.intentId,
      payload: event.payload,
      hcsSequence: event.hcsSequence,
    };
    this.state.audit.push(full);
    this.persist();
    return full;
  }

  auditTrail(): AuditEvent[] {
    return [...this.state.audit];
  }

  /** Sum of spend that counts against today's daily limit: executed plus
   *  human-approved-not-yet-executed, per asset, for the current UTC day. */
  spentToday(now: Date = new Date()): Record<string, string> {
    const day = now.toISOString().slice(0, 10);
    const totals = new Map<string, bigint>();
    for (const rec of Object.values(this.state.records)) {
      if (rec.status !== "executed" && rec.status !== "approved_pending_execution") continue;
      if (!rec.updatedAt.startsWith(day)) continue;
      const amt = parseAmount(rec.intent.amount);
      if (amt === null) continue;
      totals.set(rec.intent.asset, (totals.get(rec.intent.asset) ?? 0n) + amt);
    }
    const out: Record<string, string> = {};
    for (const [asset, v] of totals) {
      const whole = v / 100_000_000n;
      const frac = (v % 100_000_000n).toString().padStart(8, "0").replace(/0+$/, "");
      out[asset] = frac ? `${whole}.${frac}` : `${whole}`;
    }
    return out;
  }
}
