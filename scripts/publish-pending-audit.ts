import { buildRuntime } from "../src/lib/factory.js";

/**
 * Publish every locally recorded audit event that has no HCS sequence
 * number yet, in trail order, and stamp the sequence numbers back into
 * the store. This is the durable counterpart of the audit layer's
 * in-memory retry queue: events appended while the topic was unreachable
 * (or before the gateway wiring published them) are recovered from the
 * store itself, so the public trail can be made complete after the fact.
 *
 * Usage: npm run publish:pending-audit
 */
async function main(): Promise<void> {
  const { store, gateway, cfg } = buildRuntime();
  if (cfg.dryRun) throw new Error("DRY_RUN is on — refusing to publish from a dry-run runtime.");
  if (!cfg.auditTopicId) throw new Error("AUDIT_TOPIC_ID is not configured in .env.");
  const pending = store.auditTrail().filter((e) => e.hcsSequence === undefined);
  console.log(`[publish-pending] ${pending.length} unsynced event(s), topic ${cfg.auditTopicId}`);
  for (const event of pending) {
    await gateway.publishAppended(event);
    console.log(`[publish-pending] seq ${event.seq} (${event.type}) -> ${event.hcsSequence ?? "STILL UNSYNCED"}`);
  }
  const remaining = store.auditTrail().filter((e) => e.hcsSequence === undefined).length;
  console.log(`[publish-pending] done; ${remaining} event(s) still unsynced.`);
  if (remaining > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
