/**
 * Core types for Agent Payguard.
 *
 * The agent never touches the Hedera account directly. It proposes an
 * *intent* — a structured description of what it wants to do — and the
 * policy gate decides: APPROVE (execute now), ESCALATE (park it until a
 * human approves), or REJECT (never execute). Every step is audited.
 */

/** Kinds of value-moving actions the gate understands. */
export type IntentKind =
  | "hbar_transfer" // plain HBAR payment to a counterparty
  | "token_transfer" // HTS token payment to a counterparty
  | "swap" // DeFi swap through an executor (SaucerSwap or fallback venue)
  | "service_payment"; // paying for the agent's own inputs (data, inference)

/** A structured proposal from the agent. Amounts are decimal strings in the
 *  asset's human unit (e.g. "2.5" HBAR) to avoid float/precision traps. */
export interface Intent {
  id: string;
  kind: IntentKind;
  /** Asset being spent: "HBAR" or an HTS token id like "0.0.1183558". */
  asset: string;
  /** Amount of `asset` spent, decimal string in human units. */
  amount: string;
  /** Hedera account id that receives the funds / is the swap venue counterparty. */
  counterparty: string;
  /** For swaps: asset the agent wants to receive. */
  receiveAsset?: string;
  /** Human-readable reason the agent generated itself. Shown to the approver. */
  rationale: string;
  /** Free-form metadata (price snapshot, strategy name, ...). */
  meta?: Record<string, unknown>;
  createdAt: string; // ISO timestamp
}

export type Verdict = "APPROVE" | "ESCALATE" | "REJECT";

export type ReasonCode =
  | "WITHIN_LIMITS"
  | "KILL_SWITCH_ON"
  | "ASSET_NOT_ALLOWED"
  | "COUNTERPARTY_NOT_ALLOWLISTED"
  | "INVALID_AMOUNT"
  | "ABOVE_APPROVAL_THRESHOLD"
  | "ABOVE_PER_TX_LIMIT"
  | "ABOVE_DAILY_LIMIT";

export interface PolicyDecision {
  verdict: Verdict;
  reasons: ReasonCode[];
  /** The rule that produced the final verdict, for the audit trail. */
  decidedBy: string;
  evaluatedAt: string; // ISO timestamp
}

/** The policy the owner configures. All amounts are decimal strings in the
 *  asset's human unit, keyed by asset ("HBAR" or token id). */
export interface Policy {
  /** Master switch. When true, every intent is rejected. */
  killSwitch: boolean;
  /** Assets the agent may spend at all. */
  allowedAssets: string[];
  /** Counterparty accounts the agent may pay without escalation-by-default. */
  counterpartyAllowlist: string[];
  /** Per-asset single-transaction hard cap. Above this: REJECT. */
  perTxLimit: Record<string, string>;
  /** Per-asset cap on executed + approved spend per UTC calendar day.
   *  Above: REJECT. */
  dailyLimit: Record<string, string>;
  /** Per-asset amount above which a human must approve. Above: ESCALATE
   *  (but still below the hard caps). */
  approvalThreshold: Record<string, string>;
}

export const DEFAULT_POLICY: Policy = {
  killSwitch: false,
  allowedAssets: ["HBAR"],
  counterpartyAllowlist: [],
  perTxLimit: { HBAR: "50" },
  dailyLimit: { HBAR: "100" },
  approvalThreshold: { HBAR: "10" },
};
