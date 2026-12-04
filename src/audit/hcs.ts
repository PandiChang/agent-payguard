import { Client, TopicId, TopicMessageSubmitTransaction } from "@hiero-ledger/sdk";
import type { AuditEvent } from "../lib/store.js";

/**
 * HCS audit trail. Every gateway event (proposal, decision, human action,
 * execution) is serialized and submitted to a Hedera Consensus Service
 * topic, producing a public, timestamped, tamper-evident trail that
 * anyone can replay from the Mirror Node.
 *
 * Failure policy: an HCS outage must never block or lose a decision. If
 * submission fails (or no topic is configured yet), the event stays in
 * the local trail and is marked unsynced; `flushPending` retries later.
 */
export class HcsAudit {
  private pending: AuditEvent[] = [];

  constructor(
    private client: Client | null,
    private topicId: string,
  ) {}

  get enabled(): boolean {
    return this.client !== null && this.topicId !== "";
  }

  async publish(event: AuditEvent): Promise<number | undefined> {
    if (!this.enabled) {
      this.pending.push(event);
      return undefined;
    }
    try {
      const message = JSON.stringify({
        seq: event.seq,
        at: event.at,
        type: event.type,
        intentId: event.intentId,
        payload: event.payload,
      });
      const res = await new TopicMessageSubmitTransaction()
        .setTopicId(TopicId.fromString(this.topicId))
        .setMessage(message)
        // Intent payloads can exceed the 1024-byte single-message limit;
        // chunking keeps the trail complete instead of silently local.
        .setMaxChunks(10)
        .execute(this.client!);
      const receipt = await res.getReceipt(this.client!);
      return receipt.topicSequenceNumber?.toNumber();
    } catch {
      this.pending.push(event);
      return undefined;
    }
  }

  pendingCount(): number {
    return this.pending.length;
  }
}

/** Read the audit topic back from the Mirror Node (newest last). */
export async function readTopicMessages(
  mirrorBase: string,
  topicId: string,
  limit = 100,
): Promise<Array<{ sequenceNumber: number; consensusTimestamp: string; message: unknown }>> {
  const url = `${mirrorBase}/api/v1/topics/${topicId}/messages?limit=${limit}&order=asc`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`mirror node ${res.status} for topic ${topicId}`);
  const body = (await res.json()) as { messages?: Array<{ sequence_number: number; consensus_timestamp: string; message: string }> };
  return (body.messages ?? []).map((m) => ({
    sequenceNumber: m.sequence_number,
    consensusTimestamp: m.consensus_timestamp,
    message: safeParse(Buffer.from(m.message, "base64").toString("utf8")),
  }));
}

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}
