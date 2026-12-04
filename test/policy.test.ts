import { describe, expect, it } from "vitest";
import { evaluateIntent, parseAmount } from "../src/policy/engine.js";
import { DEFAULT_POLICY, type Intent, type Policy } from "../src/policy/types.js";

const basePolicy: Policy = {
  ...structuredClone(DEFAULT_POLICY),
  counterpartyAllowlist: ["0.0.1111", "0.0.2222"],
};

function intent(overrides: Partial<Intent> = {}): Intent {
  return {
    id: "test-1",
    kind: "hbar_transfer",
    asset: "HBAR",
    amount: "1",
    counterparty: "0.0.1111",
    rationale: "test",
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

const noSpend = { spentToday: {} };

describe("parseAmount", () => {
  it("parses plain and decimal amounts", () => {
    expect(parseAmount("1")).toBe(100_000_000n);
    expect(parseAmount("0.00000001")).toBe(1n);
    expect(parseAmount("2.5")).toBe(250_000_000n);
    expect(parseAmount(" 3 ")).toBe(300_000_000n);
  });
  it("rejects zero, negatives, exponents and junk", () => {
    expect(parseAmount("0")).toBeNull();
    expect(parseAmount("0.0")).toBeNull();
    expect(parseAmount("-5")).toBeNull();
    expect(parseAmount("1e3")).toBeNull();
    expect(parseAmount("abc")).toBeNull();
    expect(parseAmount("")).toBeNull();
    expect(parseAmount("1.000000001")).toBeNull(); // sub-tinybar precision
  });
  it("accepts trailing zeros beyond 8dp", () => {
    expect(parseAmount("1.100000000")).toBe(110_000_000n);
  });
});

describe("evaluateIntent", () => {
  it("approves a small payment to an allowlisted counterparty", () => {
    const d = evaluateIntent(basePolicy, intent(), noSpend);
    expect(d.verdict).toBe("APPROVE");
    expect(d.reasons).toContain("WITHIN_LIMITS");
  });

  it("rejects when the kill switch is on, even for a tiny payment", () => {
    const d = evaluateIntent({ ...basePolicy, killSwitch: true }, intent({ amount: "0.00000001" }), noSpend);
    expect(d.verdict).toBe("REJECT");
    expect(d.reasons).toContain("KILL_SWITCH_ON");
  });

  it("rejects a counterparty that is not allowlisted", () => {
    const d = evaluateIntent(basePolicy, intent({ counterparty: "0.0.9999" }), noSpend);
    expect(d.verdict).toBe("REJECT");
    expect(d.reasons).toContain("COUNTERPARTY_NOT_ALLOWLISTED");
  });

  it("rejects an asset that is not allowed", () => {
    const d = evaluateIntent(basePolicy, intent({ asset: "0.0.1234" }), noSpend);
    expect(d.verdict).toBe("REJECT");
    expect(d.reasons).toContain("ASSET_NOT_ALLOWED");
  });

  it("rejects malformed and zero amounts", () => {
    expect(evaluateIntent(basePolicy, intent({ amount: "0" }), noSpend).verdict).toBe("REJECT");
    expect(evaluateIntent(basePolicy, intent({ amount: "-3" }), noSpend).verdict).toBe("REJECT");
    expect(evaluateIntent(basePolicy, intent({ amount: "1e2" }), noSpend).verdict).toBe("REJECT");
  });

  it("escalates amounts above the approval threshold but below hard caps", () => {
    const d = evaluateIntent(basePolicy, intent({ amount: "25" }), noSpend); // threshold 10, per-tx 50
    expect(d.verdict).toBe("ESCALATE");
    expect(d.reasons).toContain("ABOVE_APPROVAL_THRESHOLD");
  });

  it("approves an amount exactly at the approval threshold", () => {
    expect(evaluateIntent(basePolicy, intent({ amount: "10" }), noSpend).verdict).toBe("APPROVE");
  });

  it("rejects amounts above the per-transaction hard cap instead of escalating", () => {
    const d = evaluateIntent(basePolicy, intent({ amount: "50.00000001" }), noSpend);
    expect(d.verdict).toBe("REJECT");
    expect(d.reasons).toContain("ABOVE_PER_TX_LIMIT");
  });

  it("approves an amount exactly at the per-transaction cap only if daily allows", () => {
    const d = evaluateIntent(basePolicy, intent({ amount: "50" }), noSpend);
    expect(d.verdict).toBe("ESCALATE"); // above threshold 10, at cap 50 -> escalate, not reject
  });

  it("rejects when today's spend plus this amount crosses the daily cap", () => {
    const d = evaluateIntent(basePolicy, intent({ amount: "5" }), { spentToday: { HBAR: "96" } });
    expect(d.verdict).toBe("REJECT");
    expect(d.reasons).toContain("ABOVE_DAILY_LIMIT");
  });

  it("approves when today's spend plus this amount lands exactly on the daily cap", () => {
    const d = evaluateIntent(basePolicy, intent({ amount: "4" }), { spentToday: { HBAR: "96" } });
    expect(d.verdict).toBe("APPROVE");
  });

  it("does not let float-style amounts slip past limits", () => {
    // 0.1 + 0.2 !== 0.3 in floats; scaled-integer math must be exact.
    const d = evaluateIntent(basePolicy, intent({ amount: "0.3" }), { spentToday: { HBAR: "99.7" } });
    expect(d.verdict).toBe("APPROVE"); // exactly 100 total
    const d2 = evaluateIntent(basePolicy, intent({ amount: "0.30000001" }), { spentToday: { HBAR: "99.7" } });
    expect(d2.verdict).toBe("REJECT");
  });

  it("kill switch takes precedence over every other rule", () => {
    const d = evaluateIntent(
      { ...basePolicy, killSwitch: true },
      intent({ counterparty: "0.0.9999", amount: "99999" }),
      noSpend,
    );
    expect(d.reasons).toEqual(["KILL_SWITCH_ON"]);
  });
});
