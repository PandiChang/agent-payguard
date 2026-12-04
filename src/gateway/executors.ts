import {
  AccountId,
  Client,
  Hbar,
  HbarUnit,
  PrivateKey,
  TokenId,
  TransferTransaction,
} from "@hiero-ledger/sdk";
import type { Intent } from "../policy/types.js";
import { evmAddress } from "../lib/hedera.js";

/**
 * Executors are the only code paths that can move money, and the gateway
 * only calls them after a policy APPROVE (or a human approval of an
 * ESCALATE). Each executor handles one venue/kind; the gateway picks the
 * first that supports the intent.
 */

export interface ExecutionResult {
  txId: string;
  detail?: Record<string, unknown>;
}

export interface Executor {
  name: string;
  supports(intent: Intent): boolean;
  execute(intent: Intent): Promise<ExecutionResult>;
}

/** Simulates execution. Used in dry-run mode and in tests/demo before the
 *  testnet accounts are funded. Clearly labelled in every output. */
export class DryRunExecutor implements Executor {
  name = "dry-run";
  supports(): boolean {
    return true;
  }
  async execute(intent: Intent): Promise<ExecutionResult> {
    return {
      txId: `dry-run-${intent.id}`,
      detail: { simulated: true, note: "No transaction was submitted (DRY_RUN)." },
    };
  }
}

function operatorOf(client: Client): AccountId {
  if (!client.operatorAccountId) throw new Error("client has no operator");
  return client.operatorAccountId;
}

const decimalsCache = new Map<string, number>();
export async function tokenDecimals(tokenId: string, mirrorBase = "https://testnet.mirrornode.hedera.com"): Promise<number> {
  const hit = decimalsCache.get(tokenId);
  if (hit !== undefined) return hit;
  const res = await fetch(`${mirrorBase}/api/v1/tokens/${tokenId}`);
  if (!res.ok) throw new Error(`mirror token lookup failed: ${res.status}`);
  const body = (await res.json()) as { decimals: string };
  const d = Number(body.decimals);
  decimalsCache.set(tokenId, d);
  return d;
}

/** Plain HBAR / HTS token transfers from the agent account (SDK). */
export class TransferExecutor implements Executor {
  name = "hedera-transfer";
  constructor(private client: Client) {}
  supports(intent: Intent): boolean {
    return intent.kind === "hbar_transfer" || intent.kind === "service_payment" || intent.kind === "token_transfer";
  }
  async execute(intent: Intent): Promise<ExecutionResult> {
    const amount = Number(intent.amount);
    if (!Number.isFinite(amount) || amount <= 0) throw new Error(`bad amount ${intent.amount}`);
    const agent = operatorOf(this.client);
    const tx = new TransferTransaction();
    if (intent.asset === "HBAR") {
      tx.addHbarTransfer(intent.counterparty, Hbar.from(amount, HbarUnit.Hbar)).addHbarTransfer(
        agent,
        Hbar.from(-amount, HbarUnit.Hbar),
      );
    } else {
      // Intent amounts are human units; HTS transfers need smallest units.
      const decimals = await tokenDecimals(intent.asset);
      const units = BigInt(Math.round(amount * 10 ** decimals));
      tx.addTokenTransfer(TokenId.fromString(intent.asset), intent.counterparty, Number(units)).addTokenTransfer(
        TokenId.fromString(intent.asset),
        agent,
        -Number(units),
      );
    }
    const res = await tx.execute(this.client);
    const receipt = await res.getReceipt(this.client);
    if (receipt.status.toString() !== "SUCCESS") throw new Error(`transfer status ${receipt.status}`);
    return { txId: res.transactionId.toString(), detail: { status: receipt.status.toString() } };
  }
}

/**
 * Fallback DeFi venue: an atomic swap against a project-operated market
 * maker account, executed as ONE Hedera transfer transaction that moves
 * HBAR agent->MM and token MM->agent together. Atomicity is native: both
 * legs settle or neither does. Used if the SaucerSwap route is down; the
 * rate comes from the strategy's reference price (intent.meta.rate =
 * token human units received per 1 HBAR).
 */
export class AtomicSwapExecutor implements Executor {
  name = "atomic-swap-mm";
  constructor(
    private client: Client,
    private mmAccountId: string,
    private mmPrivateKey: string,
    private demoTokenId: string,
  ) {}
  supports(intent: Intent): boolean {
    // The MM only holds the project's demo token (tUSD) — it must never
    // be selected for swaps into any other asset.
    return intent.kind === "swap" && intent.asset === "HBAR" && intent.receiveAsset === this.demoTokenId;
  }
  async execute(intent: Intent): Promise<ExecutionResult> {
    const rate = Number((intent.meta?.rate as number) ?? 0);
    if (!rate || rate <= 0) throw new Error("atomic swap needs meta.rate (token per HBAR)");
    const hbarAmount = Number(intent.amount);
    const tokenOut = hbarAmount * rate;
    const decimals = await tokenDecimals(intent.receiveAsset!);
    const units = BigInt(Math.round(tokenOut * 10 ** decimals));
    if (units <= 0n) throw new Error("computed token output is zero");
    const agent = operatorOf(this.client);
    const tx = new TransferTransaction()
      .addHbarTransfer(this.mmAccountId, Hbar.from(hbarAmount, HbarUnit.Hbar))
      .addHbarTransfer(agent, Hbar.from(-hbarAmount, HbarUnit.Hbar))
      .addTokenTransfer(TokenId.fromString(intent.receiveAsset!), agent, Number(units))
      .addTokenTransfer(TokenId.fromString(intent.receiveAsset!), this.mmAccountId, -Number(units));
    const frozen = await tx.freezeWith(this.client);
    const signed = await frozen.sign(PrivateKey.fromStringECDSA(this.mmPrivateKey));
    const res = await signed.execute(this.client);
    const receipt = await res.getReceipt(this.client);
    if (receipt.status.toString() !== "SUCCESS") throw new Error(`atomic swap status ${receipt.status}`);
    return {
      txId: res.transactionId.toString(),
      detail: { venue: "atomic-swap-mm", rate, tokenOut: tokenOut.toString(), status: receipt.status.toString() },
    };
  }
}

/**
 * SaucerSwap V2 on Hedera testnet (official deployment, docs.saucerswap.finance):
 * SwapRouter 0.0.1414040, WHBAR contract 0.0.15057 / token 0.0.15058,
 * SAUCE 0.0.1183558. The WHBAR/SAUCE pool was verified live with
 * liquidity via the official test API on 2026-12-03.
 *
 * Route: ethers over the Hashio JSON-RPC relay (chain 296) using the
 * agent account's ECDSA key — wrap HBAR into WHBAR, approve the router,
 * then exactInputSingle. The agent account must already be associated
 * with WHBAR and the received token (setup script does this).
 * Minimum-out comes from the strategy's quote (intent.meta.minReceiveUnits,
 * smallest units of the receive token).
 */
const SAUCERSWAP_V2_ROUTER = "0.0.1414040";
const WHBAR_CONTRACT = "0.0.15057";
const WHBAR_TOKEN = "0.0.15058";
const HASHIO_RPC = "https://testnet.hashio.io/api";
const POOL_FEE = 3000; // 0.3% — matches the live testnet pool

const ERC20_ABI = [
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address owner) view returns (uint256)",
];
const WHBAR_ABI = ["function deposit() payable"];
const ROUTER_ABI = [
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96)) payable returns (uint256 amountOut)",
];

export class SaucerSwapExecutor implements Executor {
  name = "saucerswap-v2";
  constructor(private agentPrivateKeyHex: string) {}
  supports(intent: Intent): boolean {
    return intent.kind === "swap" && intent.asset === "HBAR" && !!intent.receiveAsset;
  }
  async execute(intent: Intent): Promise<ExecutionResult> {
    const { Contract, JsonRpcProvider, Wallet } = await import("ethers");
    const minOut = BigInt(String(intent.meta?.minReceiveUnits ?? "0"));
    if (minOut <= 0n) throw new Error("saucerswap swap needs meta.minReceiveUnits from a fresh quote");
    const amountInTinybar = BigInt(Math.round(Number(intent.amount) * 1e8));
    if (amountInTinybar <= 0n) throw new Error("bad swap amount");

    const provider = new JsonRpcProvider(HASHIO_RPC, 296);
    const wallet = new Wallet(this.agentPrivateKeyHex, provider);
    const whbar = new Contract(evmAddress(WHBAR_CONTRACT), WHBAR_ABI, wallet);
    const whbarToken = new Contract(evmAddress(WHBAR_TOKEN), ERC20_ABI, wallet);
    const router = new Contract(evmAddress(SAUCERSWAP_V2_ROUTER), ROUTER_ABI, wallet);

    // 1. Wrap HBAR -> WHBAR. Hedera EVM quirk: the relay denominates the
    // native *value* field in weibar (1 HBAR = 10^18 weibar = 10^10
    // tinybar), while HTS token amounts stay in their smallest units.
    // So the deposit value is tinybar x 10^10; token amounts below are not.
    const wrapTx = await whbar.deposit({ value: amountInTinybar * 10n ** 10n });
    await wrapTx.wait();
    // 2. Approve the router to pull WHBAR.
    const approveTx = await whbarToken.approve(evmAddress(SAUCERSWAP_V2_ROUTER), amountInTinybar);
    await approveTx.wait();
    // 3. Swap WHBAR -> receiveAsset.
    const swapTx = await router.exactInputSingle({
      tokenIn: evmAddress(WHBAR_TOKEN),
      tokenOut: evmAddress(intent.receiveAsset!),
      fee: POOL_FEE,
      recipient: wallet.address,
      deadline: Math.floor(Date.now() / 1000) + 600,
      amountIn: amountInTinybar,
      amountOutMinimum: minOut,
      sqrtPriceLimitX96: 0,
    });
    const receipt = await swapTx.wait();
    return {
      txId: receipt.hash,
      detail: { venue: "saucerswap-v2", router: SAUCERSWAP_V2_ROUTER, wrapTx: wrapTx.hash, approveTx: approveTx.hash },
    };
  }
}
