import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  AccountCreateTransaction,
  AccountId,
  Client,
  Hbar,
  HbarUnit,
  PrivateKey,
  TokenAssociateTransaction,
  TokenCreateTransaction,
  TokenType,
  TransferTransaction,
} from "@hiero-ledger/sdk";

/**
 * Testnet account bootstrap for Agent Payguard.
 *
 * These are FRESH Hedera testnet accounts created for this project. They
 * are not the owner's wallets: no mainnet funds, no user wallet, nothing
 * to sign in any wallet app. Keys live only in .env (gitignored).
 *
 * Step 1: `npm run setup:accounts -- keys`
 *   Generates ECDSA keypairs for owner/agent/counterparty/market-maker,
 *   writes them to .env, and prints the owner EVM address.
 * Step 2: fund the owner EVM address with test HBAR from the Hedera
 *   faucet (https://portal.hedera.com/faucet — 100 test HBAR, creates a
 *   hollow account that the first signed transaction finalises).
 * Step 3: `npm run setup:accounts -- create`
 *   Creates the agent/counterparty/MM accounts, creates the fallback
 *   venue token (tUSD, treasury = MM), associates tokens, prints the
 *   account ids and writes them into .env.
 */

const ENV_FILE = ".env";
export const SAUCE_TOKEN_ID = "0.0.1183558";

function upsertEnv(vars: Record<string, string>): void {
  let text = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, "utf8") : "";
  for (const [k, v] of Object.entries(vars)) {
    const line = `${k}=${v}`;
    if (new RegExp(`^${k}=.*$`, "m").test(text)) text = text.replace(new RegExp(`^${k}=.*$`, "m"), line);
    else text += (text.endsWith("\n") || text === "" ? "" : "\n") + line + "\n";
  }
  writeFileSync(ENV_FILE, text);
}

function envVal(name: string): string {
  const text = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, "utf8") : "";
  const m = text.match(new RegExp(`^${name}=(.*)$`, "m"));
  if (!m) throw new Error(`${name} missing in .env — run the keys step first`);
  return m[1].trim();
}

function envValOpt(name: string): string | undefined {
  const text = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, "utf8") : "";
  const m = text.match(new RegExp(`^${name}=(.*)$`, "m"));
  return m ? m[1].trim() : undefined;
}

function keysStep(): void {
  const roles = ["OWNER", "AGENT", "COUNTERPARTY", "MM"] as const;
  const out: Record<string, string> = {};
  for (const role of roles) {
    const key = PrivateKey.generateECDSA();
    out[`${role}_PRIVATE_KEY`] = key.toStringRaw();
    out[`${role}_EVM_ADDRESS`] = "0x" + key.publicKey.toEvmAddress();
  }
  upsertEnv(out);
  console.log("Generated fresh testnet keypairs and wrote them to .env (gitignored).");
  console.log(`Fund this owner EVM address at https://portal.hedera.com/faucet :\n  ${out.OWNER_EVM_ADDRESS}`);
  console.log("Then run: npm run setup:accounts -- create");
}

async function createStep(): Promise<void> {
  const ownerKey = PrivateKey.fromStringECDSA(envVal("OWNER_PRIVATE_KEY"));
  const ownerEvm = envVal("OWNER_EVM_ADDRESS");
  // Prefer the mirror-node-resolved numeric id once the hollow account
  // exists on-chain: node 0.0.7 rejected the long-zero EVM form as payer
  // (PAYER_ACCOUNT_NOT_FOUND) even though the account was funded.
  let ownerId: AccountId;
  try {
    ownerId = AccountId.fromString(envVal("OWNER_ACCOUNT_ID"));
  } catch {
    ownerId = AccountId.fromEvmAddress(0, 0, ownerEvm.replace(/^0x/, ""));
  }
  const client = Client.forTestnet().setOperator(ownerId, ownerKey);

  // First transaction finalises the hollow account.
  const created: Record<string, string> = { OWNER_ACCOUNT_ID: ownerId.toString() };
  for (const role of ["AGENT", "COUNTERPARTY", "MM"] as const) {
    // Resume support: if a previous run already created this account and
    // its id was written back to .env, reuse it instead of creating a
    // duplicate (a mid-step failure must not restart the whole bootstrap).
    const existing = envValOpt(`${role}_ACCOUNT_ID`);
    if (existing) {
      created[`${role}_ACCOUNT_ID`] = existing;
      console.log(`${role} account: ${existing} (reused from .env)`);
      continue;
    }
    const key = PrivateKey.fromStringECDSA(envVal(`${role}_PRIVATE_KEY`));
    const create = new AccountCreateTransaction().setInitialBalance(new Hbar(20));
    if (role === "AGENT") {
      // The agent also acts through EVM tooling (ethers + JSON-RPC relay),
      // which resolves accounts by their key-derived EVM address. Creating
      // the account WITH that alias keeps the SDK account id and the EVM
      // address pointing at one and the same account.
      create.setKeyWithAlias(key.publicKey, key.publicKey);
    } else {
      create.setKeyWithoutAlias(key.publicKey);
    }
    const res = await create.execute(client);
    const receipt = await res.getReceipt(client);
    created[`${role}_ACCOUNT_ID`] = receipt.accountId!.toString();
    console.log(`${role} account: ${created[`${role}_ACCOUNT_ID`]}`);
  }

  const agentId = created.AGENT_ACCOUNT_ID;
  const mmId = created.MM_ACCOUNT_ID;
  const mmKey = PrivateKey.fromStringECDSA(envVal("MM_PRIVATE_KEY"));
  const agentKey = PrivateKey.fromStringECDSA(envVal("AGENT_PRIVATE_KEY"));

  // Fallback-venue token: tUSD, treasury = market maker.
  const mmClient = Client.forTestnet().setOperator(AccountId.fromString(mmId), mmKey);
  const tokenRes = await new TokenCreateTransaction()
    // The SDK default max fee for token creation is 30 HBAR and the
    // node checks the payer balance against that cap, so a 20-HBAR
    // treasury is rejected with INSUFFICIENT_PAYER_BALANCE. The real
    // fee is not tiny either: testnet converts the $1.00 schedule fee
    // at the testnet rate (~21.35 HBAR observed via the $0.05 account
    // creation charging 1.067 HBAR). Cap at 25 HBAR — above the real
    // fee, below the topped-up treasury balance. Cap only: the network
    // still charges its actual fee.
    .setMaxTransactionFee(new Hbar(25))
    .setTokenName("Payguard Test USD")
    .setTokenSymbol("tUSD")
    .setTokenType(TokenType.FungibleCommon)
    .setDecimals(6)
    .setInitialSupply(1_000_000_000_000) // 1,000,000 tUSD in smallest units
    .setTreasuryAccountId(mmId)
    .setSupplyKey(mmKey.publicKey)
    .execute(mmClient);
  const tokenReceipt = await tokenRes.getReceipt(mmClient);
  const tokenId = tokenReceipt.tokenId!.toString();
  created.DEMO_TOKEN_ID = tokenId;
  console.log(`tUSD token: ${tokenId} (treasury ${mmId})`);

  // Associations: agent needs WHBAR (wrap credits it), SAUCE (SaucerSwap
  // receive) and tUSD (fallback venue receive).
  const agentClient = Client.forTestnet().setOperator(AccountId.fromString(agentId), agentKey);
  const assocRes = await new TokenAssociateTransaction()
    .setAccountId(agentId)
    .setTokenIds(["0.0.15058", SAUCE_TOKEN_ID, tokenId])
    .execute(agentClient);
  await assocRes.getReceipt(agentClient);
  console.log(`agent ${agentId} associated with SAUCE ${SAUCE_TOKEN_ID} and tUSD ${tokenId}`);

  upsertEnv(created);
  console.log("Account ids written to .env. Setup complete.");
}

async function main(): Promise<void> {
  const step = process.argv[2];
  if (step === "keys") keysStep();
  else if (step === "create") await createStep();
  else {
    console.log("usage: npm run setup:accounts -- keys|create");
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
