# Agent Payguard 🛡️

**A policy gate between an AI agent and its Hedera account.**

An autonomous agent that can move money needs a brake pedal, not just a
gas pedal. Payguard is that brake: the agent never touches the account
directly. Every spend is proposed as a structured **intent**, checked
against an owner-configured **policy** — per-transaction caps, a daily
cap, asset and counterparty allowlists, a human-approval threshold, and
a kill switch — and answered with one of three verdicts:

- **APPROVE** — inside every limit: execute immediately.
- **ESCALATE** — above the approval threshold but inside the hard caps:
  park it until a human approves it in the console. At approval time the
  hard caps are **re-checked against the current ledger**, so a parked
  intent cannot execute if the world changed underneath it.
- **REJECT** — outside a hard cap, off the allowlist, or the kill switch
  is on: terminal. No human can override a hard cap from the queue.

Every proposal, decision, human action and execution result is written
to a **Hedera Consensus Service topic** — a public, timestamped audit
trail anyone can replay from the Mirror Node.

Built for **ETHGlobal Agentic Markets 2026**, targeting the Hedera
**Smartest DeFi Agent** prize: the agent runs a rule-based smart-DCA
strategy on SaucerSwap (testnet), reacting to live pool prices — and
every one of its trades has to pass the gate first.

## Architecture

```
┌──────────────┐  intent (JSON)  ┌───────────────┐  approved only  ┌──────────────────┐
│ Agent brain  │ ──────────────▶ │ Payguard gate │ ──────────────▶ │ Executors        │
│ rule-based   │                 │ policy engine │                 │ SaucerSwap V2 /  │
│ smart DCA    │                 │ + human queue │                 │ atomic-swap /    │
└──────────────┘                 └──────┬────────┘                 │ plain transfers  │
       ▲                                │ every step               └────────┬─────────┘
       │ live pool price                ▼                                 │
       │                         HCS audit topic                   Hedera testnet
       └──── Web console: policy editor · approval queue · audit trail · ledger (HashScan links)
```

Components:

| Piece | Where | What it does |
|---|---|---|
| Policy engine | `src/policy/` | Pure, deterministic three-state evaluation. Amounts compared as scaled integers (10⁸) parsed from decimal strings — float error can never smuggle a spend past a limit. Unit-tested. |
| Gateway | `src/gateway/gateway.ts` | The single choke point. Propose → decide → execute / park / reject; human approvals re-check hard caps. |
| Executors | `src/gateway/executors.ts` | The only code that moves money: SaucerSwap V2 swaps (ethers over the Hashio relay), an atomic-swap fallback venue (one native transfer transaction, both legs settle or neither), and plain HBAR/HTS transfers via the Hiero SDK. A dry-run executor simulates for offline demos. |
| Agent | `src/agent/` | Rule-based smart DCA: reads the live WHBAR/SAUCE pool price from the SaucerSwap testnet API, compares it with a rolling EMA baseline, and proposes a fixed-tranche dip-buy (with min-out from the live quote) when the price dips ≥3% under baseline — subject to cooldown and a daily tranche budget. Every tick, traded or not, is written to the audit trail with its reasoning. |
| Audit | `src/audit/` | HCS topic publisher + Mirror Node reader. An HCS outage never blocks a decision: events queue locally and are marked unsynced. |
| Console | `src/console/` | Server-rendered web UI, no build step: policy editor, approval queue, audit trail, ledger with HashScan links. |

The gateway is built on the **Hedera Agent Kit v4** stack
(`@hashgraph/hedera-agent-kit` + `@hiero-ledger/sdk`): the agent account
and its tooling follow the kit's account model, and Payguard's policy
layer sits exactly where the kit's Hooks & Policies mechanism is meant
to be extended — as an independent, inspectable gate with its own
three-state semantics, approval queue and audit trail.

## How the agent makes its decisions

Deliberately **rule-based, not free-form LLM trading** — the demo must
be reproducible and every decision auditable:

1. Read the live SAUCE/HBAR mid price from the SaucerSwap testnet V2
   pool (fallback: token USD price ratio).
2. Compare with the rolling EMA baseline (α = 0.2, seeded on first read).
3. If price ≤ baseline × (1 − 3%), cooldown elapsed, and the daily
   tranche budget remains → propose one 2 HBAR dip-buy intent. The
   rationale embedded in the intent carries the actual numbers
   (deviation %, baseline, expected output, min-out after 2% slippage).
4. Otherwise stand pat — and record *why* in the audit trail. A decision
   not to act is still a decision.

The strategy proposes; **the policy gate disposes**. If the venue is not
on the owner's allowlist, the gate rejects the strategy's own intents —
you can watch exactly that happen by removing it.

## Economic model

The agent's account is funded with test HBAR by the owner. Its intended
economics (the same loop the Most Profitable Agent prize asks for):

- **Spends**: DCA tranches into SAUCE through the gate; small
  `service_payment` intents for its own inputs (market data), also
  through the gate.
- **Earns** (roadmap, not required for the DeFi prize): a per-call
  price-signal endpoint other agents can pay in HBAR — receipts land in
  the same ledger, so income and costs are visible side by side on
  HashScan.
- **Owner protection**: the daily cap bounds worst-case daily loss to
  the configured amount; the kill switch stops everything instantly.

## Honest boundaries

- This is a **custodial-gate model**: the gateway service holds the
  agent account's key and enforces policy in code. It is *not* a
  smart-contract vault and does not claim on-chain enforcement; a
  compromised gateway host is a compromised agent account (bounded by
  the account's balance). The policy caps bound the blast radius of a
  *misbehaving agent*, which is the threat model this project addresses.
- Testnet only. Test HBAR has no monetary value.
- Prices come from a thin testnet pool; quotes are indicative.

## Setup

Prerequisites: Node ≥ 20.

```bash
npm install
npm test            # policy engine + gateway unit tests
npm run demo        # the four-act story in an offline dry-run sandbox
```

Going live on testnet (fresh project accounts — **not** your wallet):

```bash
npm run setup:accounts -- keys     # generates testnet keypairs into .env
# fund the printed owner EVM address at https://portal.hedera.com/faucet
npm run setup:accounts -- create   # creates accounts + tUSD fallback token + associations
npm run setup:topic                # creates the HCS audit topic
# set the demo policy (allowlist the counterparty + the swap venue) in the console,
# flip DRY_RUN=false in .env, then:
npm run console                    # http://localhost:4317
npm run agent -- 5 10              # 5 strategy ticks, 10s apart
npm run demo -- --live             # the four acts, on testnet for real
```

## Submission notes

- Event: ETHGlobal Agentic Markets 2026 (async, Dec 3–10, 2026); project
  submitted by Dec 6, 17:00 UTC. Solo entry.
- Prize targeted: Hedera — Smartest DeFi Agent ($7,000).
- **On-chain proof (Hedera testnet, live run 2026-12-05, all links verified)**:
  - The recorded run itself is committed at `data/state.json`: clone this repo, `npm install`, `npm run console`, and the ledger / audit views show the actual policy, all four demo records and the 18-event audit trail — no setup or keys needed to look.
  - Agent account: [0.0.11733255](https://hashscan.io/testnet/account/0.0.11733255)
  - HCS audit topic: [0.0.11733511](https://hashscan.io/testnet/topic/0.0.11733511) — 18 events for the recorded demo run (policy edit, 5 strategy ticks, all four acts), replayable from the Mirror Node
  - Act 1 — small payment, APPROVE → executed: [tx](https://hashscan.io/testnet/transaction/0.0.11733255@1796418333.601442202)
  - Act 2 — large payment, ESCALATE → human-approved → executed: [tx](https://hashscan.io/testnet/transaction/0.0.11733255@1796418341.246400294)
  - Act 3 — payment to a non-allowlisted stranger: REJECTED at the gate; no transaction exists, by design
  - Act 4 — strategy swap, APPROVE → executed on SaucerSwap V2: [tx](https://hashscan.io/testnet/transaction/0x85cb893d91e948220f881efa12f0a64649fa201a510e76d1ea066e6e7b29f74b)
  - Demo token (atomic-swap fallback venue): [0.0.11733350](https://hashscan.io/testnet/token/0.0.11733350)
- **AI tooling disclosure**: this project was built with an AI coding
  agent (Muse / Muse Spark) under human direction — architecture,
  product decisions, policy parameters and the submission itself are the
  human's; the agent assisted with implementation and testing. Video
  narration, where required, is a real human voice (no synthetic audio),
  per the event rules.
