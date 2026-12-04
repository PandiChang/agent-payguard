import { AccountId, Client, PrivateKey } from "@hiero-ledger/sdk";
import type { PayguardConfig } from "./config.js";

/** Build a testnet client whose operator is the agent account. The gateway
 *  signs only as the agent — never as the owner, never as any user wallet. */
export function agentClient(cfg: PayguardConfig): Client {
  const client = Client.forTestnet();
  client.setOperator(AccountId.fromString(cfg.agentAccountId), PrivateKey.fromStringECDSA(cfg.agentPrivateKey));
  return client;
}

/** Convert a Hedera entity id (0.0.1234) to its EVM address form. */
export function evmAddress(entityId: string): string {
  const num = BigInt(entityId.split(".")[2]);
  return "0x" + num.toString(16).padStart(40, "0");
}
