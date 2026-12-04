import { Client } from "@hiero-ledger/sdk";
import { loadConfig, type PayguardConfig } from "./config.js";
import { Store } from "./store.js";
import { agentClient } from "./hedera.js";
import { HcsAudit } from "../audit/hcs.js";
import { Gateway } from "../gateway/gateway.js";
import {
  AtomicSwapExecutor,
  DryRunExecutor,
  SaucerSwapExecutor,
  TransferExecutor,
  type Executor,
} from "../gateway/executors.js";

export interface Runtime {
  cfg: PayguardConfig;
  store: Store;
  gateway: Gateway;
  client: Client | null;
}

/** Composition root. In dry-run mode no Hedera client is created and the
 *  only executor simulates — the full policy/approval/audit flow still
 *  runs for real, locally. */
export function buildRuntime(cfg: PayguardConfig = loadConfig()): Runtime {
  const store = new Store(cfg.dataDir);
  let client: Client | null = null;
  let executors: Executor[];
  if (cfg.dryRun) {
    executors = [new DryRunExecutor()];
  } else {
    client = agentClient(cfg);
    const rawKey = cfg.agentPrivateKey.startsWith("0x") ? cfg.agentPrivateKey : `0x${cfg.agentPrivateKey}`;
    executors = [new SaucerSwapExecutor(rawKey)];
    const mmId = process.env.MM_ACCOUNT_ID ?? "";
    const mmKey = process.env.MM_PRIVATE_KEY ?? "";
    const demoTokenId = process.env.DEMO_TOKEN_ID ?? "";
    if (mmId && mmKey && demoTokenId) executors.push(new AtomicSwapExecutor(client, mmId, mmKey, demoTokenId));
    executors.push(new TransferExecutor(client));
  }
  const audit = new HcsAudit(client, cfg.auditTopicId);
  const gateway = new Gateway(store, audit, executors);
  return { cfg, store, gateway, client };
}
