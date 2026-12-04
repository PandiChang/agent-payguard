import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { TopicCreateTransaction } from "@hiero-ledger/sdk";
import { loadConfig } from "../src/lib/config.js";
import { agentClient } from "../src/lib/hedera.js";

/**
 * Create the HCS audit topic (operator = agent account) and record its id
 * in .env as AUDIT_TOPIC_ID. Run once, after setup:accounts.
 */
async function main(): Promise<void> {
  const cfg = loadConfig();
  const client = agentClient(cfg);
  const res = await new TopicCreateTransaction()
    .setTopicMemo("Agent Payguard audit trail — ETHGlobal Agentic Markets 2026")
    .execute(client);
  const receipt = await res.getReceipt(client);
  const topicId = receipt.topicId!.toString();
  console.log(`Audit topic created: ${topicId}`);
  console.log(`HashScan: https://hashscan.io/testnet/topic/${topicId}`);

  const text = existsSync(".env") ? readFileSync(".env", "utf8") : "";
  const line = `AUDIT_TOPIC_ID=${topicId}`;
  writeFileSync(".env", /^AUDIT_TOPIC_ID=.*$/m.test(text) ? text.replace(/^AUDIT_TOPIC_ID=.*$/m, line) : text + line + "\n");
  console.log("AUDIT_TOPIC_ID written to .env");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
