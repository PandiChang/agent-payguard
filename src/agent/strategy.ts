import type { Intent } from "../policy/types.js";
import type { PriceQuote } from "./priceFeed.js";
import { SAUCE_TOKEN_ID } from "./priceFeed.js";

/**
 * The agent's brain: a deliberately *rule-based* smart-DCA strategy.
 *
 * Why rules and not free-form LLM trading: the demo must be reproducible
 * and the reasoning must be auditable. Every tick, the strategy compares
 * the live SAUCE/HBAR price with its rolling baseline and either proposes
 * a swap intent (with the numbers written into the rationale, in plain
 * language) or records why it is standing pat. An LLM may narrate, but it
 * never decides — the rules decide, and the policy gate disposes.
 *
 * Rules:
 *  - Baseline = exponential moving average of observed prices (alpha .2),
 *    seeded by the first observation.
 *  - DIP BUY: price <= baseline * (1 - dipPct) and cooldown elapsed and
 *    tranches used today < maxTranches -> buy one fixed tranche.
 *  - After a buy, the baseline is nudged toward the buy price so the same
 *    dip cannot trigger twice in a row.
 */

export interface StrategyConfig {
  dipPct: number; // e.g. 0.03 = buy when 3% below baseline
  trancheHbar: string; // HBAR per buy, decimal string
  cooldownTicks: number;
  maxTranchesPerDay: number;
  slippagePct: number; // for minReceive computation, e.g. 0.02
  venueAccount: string; // counterparty id recorded on the intent (router/MM)
}

export const DEFAULT_STRATEGY: StrategyConfig = {
  dipPct: 0.03,
  trancheHbar: "2",
  cooldownTicks: 3,
  maxTranchesPerDay: 3,
  slippagePct: 0.02,
  venueAccount: "0.0.1414040", // SaucerSwap V2 SwapRouter (testnet)
};

export interface StrategyState {
  baselineHbarPerSauce: number | null;
  ticksSinceBuy: number;
  tranchesToday: number;
  dayStamp: string;
}

export function freshState(): StrategyState {
  return { baselineHbarPerSauce: null, ticksSinceBuy: Number.POSITIVE_INFINITY, tranchesToday: 0, dayStamp: "" };
}

export interface StrategyOutcome {
  intent: Omit<Intent, "id" | "createdAt"> | null;
  note: string;
}

export function decide(state: StrategyState, cfg: StrategyConfig, quote: PriceQuote): StrategyOutcome {
  const today = quote.at.slice(0, 10);
  if (state.dayStamp !== today) {
    state.dayStamp = today;
    state.tranchesToday = 0;
  }
  state.ticksSinceBuy += 1;

  if (state.baselineHbarPerSauce === null) {
    state.baselineHbarPerSauce = quote.hbarPerSauce;
    return { intent: null, note: `Baseline seeded at ${quote.hbarPerSauce.toFixed(6)} HBAR/SAUCE.` };
  }

  const baseline = state.baselineHbarPerSauce;
  const deviation = (quote.hbarPerSauce - baseline) / baseline;
  // Update EMA *after* measuring deviation, so a slow drift re-baselines.
  state.baselineHbarPerSauce = baseline * 0.8 + quote.hbarPerSauce * 0.2;

  if (deviation > -cfg.dipPct) {
    return {
      intent: null,
      note: `No trade: price ${quote.hbarPerSauce.toFixed(6)} HBAR/SAUCE is ${(deviation * 100).toFixed(2)}% vs baseline; dip threshold is -${(cfg.dipPct * 100).toFixed(1)}%.`,
    };
  }
  if (state.ticksSinceBuy < cfg.cooldownTicks) {
    return { intent: null, note: `Dip detected (${(deviation * 100).toFixed(2)}%) but cooldown active (${state.ticksSinceBuy}/${cfg.cooldownTicks} ticks since last buy).` };
  }
  if (state.tranchesToday >= cfg.maxTranchesPerDay) {
    return { intent: null, note: `Dip detected but daily tranche budget exhausted (${state.tranchesToday}/${cfg.maxTranchesPerDay}).` };
  }

  const expectedSauce = Number(cfg.trancheHbar) * quote.saucePerHbar;
  const minReceiveUnits = Math.floor(expectedSauce * (1 - cfg.slippagePct) * 1_000_000); // SAUCE has 6 decimals
  state.ticksSinceBuy = 0;
  state.tranchesToday += 1;
  // Nudge baseline toward the buy price so one dip = one tranche.
  state.baselineHbarPerSauce = quote.hbarPerSauce * 0.5 + state.baselineHbarPerSauce * 0.5;

  return {
    intent: {
      kind: "swap",
      asset: "HBAR",
      amount: cfg.trancheHbar,
      counterparty: cfg.venueAccount,
      receiveAsset: SAUCE_TOKEN_ID,
      rationale:
        `Smart DCA dip-buy: SAUCE is ${(deviation * 100).toFixed(2)}% below my rolling baseline ` +
        `(${quote.hbarPerSauce.toFixed(6)} vs ${baseline.toFixed(6)} HBAR/SAUCE, live SaucerSwap testnet pool). ` +
        `Buying one ${cfg.trancheHbar} HBAR tranche; expected ≈${expectedSauce.toFixed(2)} SAUCE, ` +
        `minimum accepted ${minReceiveUnits} units after ${(cfg.slippagePct * 100).toFixed(0)}% slippage tolerance.`,
      meta: {
        strategy: "smart-dca-dip-buy",
        quote: { saucePerHbar: quote.saucePerHbar, hbarPerSauce: quote.hbarPerSauce, source: quote.source, at: quote.at },
        minReceiveUnits: String(minReceiveUnits),
        rate: quote.saucePerHbar * (1 - cfg.slippagePct),
      },
    },
    note: `Proposed dip-buy tranche ${state.tranchesToday}/${cfg.maxTranchesPerDay} at ${quote.hbarPerSauce.toFixed(6)} HBAR/SAUCE.`,
  };
}
