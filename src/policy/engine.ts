import type { Intent, Policy, PolicyDecision, ReasonCode } from "./types.js";

/**
 * The Payguard policy engine.
 *
 * Pure and deterministic: same (policy, intent, ledger) in, same decision
 * out. No I/O, no clock access except the timestamp stamped on the result.
 * This is the piece of the system a reviewer should be able to verify by
 * reading — it is deliberately small.
 *
 * Rule order (first matching hard rule wins):
 *   1. kill switch                -> REJECT
 *   2. malformed amount           -> REJECT
 *   3. asset not allowed          -> REJECT
 *   4. counterparty not listed    -> REJECT
 *   5. amount > per-tx hard cap   -> REJECT
 *   6. spent today + amount > daily hard cap -> REJECT
 *   7. amount > approval threshold -> ESCALATE (human decides)
 *   8. otherwise                  -> APPROVE
 *
 * Amounts are compared as scaled integers (10^8) parsed from decimal
 * strings, so "0.1" + "0.2" style float error can never smuggle a spend
 * past a limit.
 */

const SCALE = 100_000_000n; // 10^8

/** Parse a decimal string into a scaled BigInt. Returns null if malformed
 *  or not strictly positive. Rejects exponent notation and >8dp precision
 *  beyond trailing zeros. */
export function parseAmount(raw: string): bigint | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const [whole, frac = ""] = s.split(".");
  if (frac.length > 8 && /[^0]/.test(frac.slice(8))) return null; // precision we cannot represent
  const fracPadded = (frac + "00000000").slice(0, 8);
  const value = BigInt(whole) * SCALE + BigInt(fracPadded || "0");
  return value > 0n ? value : null;
}

function limitFor(table: Record<string, string>, asset: string): bigint | null {
  const raw = table[asset];
  if (raw === undefined) return null;
  return parseAmount(raw);
}

export interface LedgerView {
  /** Total already spent today (executed or human-approved), per asset,
   *  as decimal strings in human units. */
  spentToday: Record<string, string>;
}

export function evaluateIntent(
  policy: Policy,
  intent: Intent,
  ledger: LedgerView,
  now: Date = new Date(),
): PolicyDecision {
  const evaluatedAt = now.toISOString();
  const done = (verdict: PolicyDecision["verdict"], reasons: ReasonCode[], decidedBy: string): PolicyDecision => ({
    verdict,
    reasons,
    decidedBy,
    evaluatedAt,
  });

  if (policy.killSwitch) {
    return done("REJECT", ["KILL_SWITCH_ON"], "killSwitch");
  }

  const amount = parseAmount(intent.amount);
  if (amount === null) {
    return done("REJECT", ["INVALID_AMOUNT"], "amountWellFormed");
  }

  if (!policy.allowedAssets.includes(intent.asset)) {
    return done("REJECT", ["ASSET_NOT_ALLOWED"], "allowedAssets");
  }

  if (!policy.counterpartyAllowlist.includes(intent.counterparty)) {
    return done("REJECT", ["COUNTERPARTY_NOT_ALLOWLISTED"], "counterpartyAllowlist");
  }

  const perTx = limitFor(policy.perTxLimit, intent.asset);
  if (perTx !== null && amount > perTx) {
    return done("REJECT", ["ABOVE_PER_TX_LIMIT"], "perTxLimit");
  }

  const daily = limitFor(policy.dailyLimit, intent.asset);
  if (daily !== null) {
    const spent = parseAmount(ledger.spentToday[intent.asset] ?? "0") ?? 0n;
    if (spent + amount > daily) {
      return done("REJECT", ["ABOVE_DAILY_LIMIT"], "dailyLimit");
    }
  }

  const threshold = limitFor(policy.approvalThreshold, intent.asset);
  if (threshold !== null && amount > threshold) {
    return done("ESCALATE", ["ABOVE_APPROVAL_THRESHOLD"], "approvalThreshold");
  }

  return done("APPROVE", ["WITHIN_LIMITS"], "default");
}
