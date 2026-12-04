import "dotenv/config";

/**
 * Runtime configuration, all from environment. The gateway service is the
 * only component that ever holds the agent account key; the key lives in
 * .env (never committed) and the account is a fresh Hedera *testnet*
 * account created for this project — it is not the owner's wallet.
 */
export interface PayguardConfig {
  network: "testnet";
  /** Gateway operator = the agent account itself (fee payer + signer). */
  agentAccountId: string;
  agentPrivateKey: string;
  /** Owner account: funds the agent, receives nothing automatically. Kept
   *  for display/ledger purposes; the gateway never signs as the owner. */
  ownerAccountId: string;
  /** Demo counterparty account (allowlisted payee in the demo policy). */
  counterpartyAccountId: string;
  /** HCS topic that receives the audit trail. Empty = local-only audit. */
  auditTopicId: string;
  mirrorBase: string;
  dataDir: string;
  consolePort: number;
  /** When true, executors simulate instead of submitting transactions. */
  dryRun: boolean;
}

function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var ${name} (see .env.example)`);
  return v;
}

export function loadConfig(): PayguardConfig {
  return {
    network: "testnet",
    agentAccountId: req("AGENT_ACCOUNT_ID"),
    agentPrivateKey: req("AGENT_PRIVATE_KEY"),
    ownerAccountId: process.env.OWNER_ACCOUNT_ID ?? "",
    counterpartyAccountId: process.env.COUNTERPARTY_ACCOUNT_ID ?? "",
    auditTopicId: process.env.AUDIT_TOPIC_ID ?? "",
    mirrorBase: process.env.MIRROR_BASE ?? "https://testnet.mirrornode.hedera.com",
    dataDir: process.env.DATA_DIR ?? "data",
    consolePort: Number(process.env.CONSOLE_PORT ?? "4317"),
    dryRun: (process.env.DRY_RUN ?? "true") !== "false",
  };
}
