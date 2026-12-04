import { createServer } from "node:http";
import { buildRuntime } from "../lib/factory.js";
import type { IntentRecord } from "../lib/store.js";

/**
 * Payguard console — the owner's window into the gate.
 * Four views: Policy (edit the rules), Approvals (the human-in-the-loop
 * queue), Audit (every proposal/decision/execution, HCS-linked), Ledger
 * (executed movements with HashScan links). Plain server-rendered HTML,
 * no build step, no framework.
 */

const { cfg, store, gateway } = buildRuntime();

function esc(s: unknown): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function hashscanTx(txId: string): string {
  return `https://hashscan.io/testnet/transaction/${txId}`;
}

function layout(title: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)} — Agent Payguard</title>
<meta http-equiv="refresh" content="20">
<style>body{font-family:system-ui,sans-serif;margin:2rem auto;max-width:960px;padding:0 1rem;color:#14213d}
nav a{margin-right:1rem}table{border-collapse:collapse;width:100%}td,th{border:1px solid #ccc;padding:.4rem .6rem;text-align:left;vertical-align:top}
.badge{padding:.1rem .5rem;border-radius:1rem;font-size:.8em;background:#e5e5e5}
.ok{background:#d3f9d8}.warn{background:#fff3bf}.bad{background:#ffe3e3}
button{cursor:pointer}pre{background:#f6f6f6;padding:1rem;overflow:auto}small{color:#666}</style></head>
<body><h1>🛡️ Agent Payguard <small>testnet · agent ${esc(cfg.agentAccountId || "(dry run)")}</small></h1>
<nav><a href="/">Policy</a><a href="/approvals">Approvals</a><a href="/audit">Audit trail</a><a href="/ledger">Ledger</a></nav><hr>${body}</body></html>`;
}

function policyView(): string {
  const p = store.policy;
  return layout("Policy", `
<h2>Policy</h2>
<p>The gate enforces this policy on every intent the agent proposes. Amounts are in each asset's human unit.</p>
<form method="post" action="/policy">
<label><input type="checkbox" name="killSwitch" ${p.killSwitch ? "checked" : ""}> Kill switch (reject everything)</label><br><br>
<label>Allowed assets (comma separated)<br><input name="allowedAssets" size="60" value="${esc(p.allowedAssets.join(","))}"></label><br><br>
<label>Counterparty allowlist (comma separated account ids)<br><input name="allowlist" size="60" value="${esc(p.counterpartyAllowlist.join(","))}"></label><br><br>
<label>HBAR per-transaction hard cap<br><input name="perTx" value="${esc(p.perTxLimit.HBAR ?? "")}"></label><br><br>
<label>HBAR daily hard cap<br><input name="daily" value="${esc(p.dailyLimit.HBAR ?? "")}"></label><br><br>
<label>HBAR human-approval threshold<br><input name="threshold" value="${esc(p.approvalThreshold.HBAR ?? "")}"></label><br><br>
<button type="submit">Save policy</button>
</form>
<p><small>Spent today (counts against the daily cap): ${esc(JSON.stringify(store.spentToday()))}</small></p>`);
}

function recordRow(r: IntentRecord, withActions: boolean): string {
  const cls = r.status === "executed" ? "ok" : r.status.includes("rejected") || r.status.includes("failed") ? "bad" : "warn";
  const actions = withActions && r.status === "escalated_pending_human"
    ? `<form method="post" action="/approve" style="display:inline"><input type="hidden" name="id" value="${esc(r.intent.id)}"><button>Approve &amp; execute</button></form>
       <form method="post" action="/reject" style="display:inline"><input type="hidden" name="id" value="${esc(r.intent.id)}"><button>Reject</button></form>`
    : "";
  const tx = r.txId ? (r.txId.startsWith("dry-run") ? esc(r.txId) : `<a href="${hashscanTx(r.txId)}">${esc(r.txId)}</a>`) : "";
  return `<tr><td>${esc(r.intent.createdAt)}</td><td>${esc(r.intent.kind)}<br><b>${esc(r.intent.amount)} ${esc(r.intent.asset)}</b> → ${esc(r.intent.counterparty)}${r.intent.receiveAsset ? `<br>for ${esc(r.intent.receiveAsset)}` : ""}</td>
<td><span class="badge">${esc(r.decision.verdict)}</span> <span class="badge ${cls}">${esc(r.status)}</span><br><small>${esc(r.intent.rationale)}</small></td><td>${tx}${actions}</td></tr>`;
}

function approvalsView(): string {
  const pending = store.pendingHuman();
  const rows = pending.map((r) => recordRow(r, true)).join("");
  return layout("Approvals", `
<h2>Approval queue</h2>
<p>Intents the policy escalated: above the approval threshold, inside the hard caps. Approving re-checks the hard caps against today's ledger before executing.</p>
${pending.length ? `<table><tr><th>When</th><th>Intent</th><th>Decision</th><th>Action</th></tr>${rows}</table>` : "<p>Nothing waiting. 🎉</p>"}`);
}

function auditView(): string {
  const rows = store.auditTrail().slice().reverse().map((e) =>
    `<tr><td>${esc(e.seq)}</td><td>${esc(e.at)}</td><td>${esc(e.type)}</td><td><pre>${esc(JSON.stringify(e.payload, null, 1))}</pre></td><td>${e.hcsSequence ?? ""}</td></tr>`).join("");
  const topic = cfg.auditTopicId
    ? `<a href="https://hashscan.io/testnet/topic/${esc(cfg.auditTopicId)}">HCS topic ${esc(cfg.auditTopicId)} on HashScan</a>`
    : "HCS topic not configured yet — trail is local-only for now.";
  return layout("Audit", `<h2>Audit trail</h2><p>${topic}</p><table><tr><th>#</th><th>At</th><th>Type</th><th>Payload</th><th>HCS seq</th></tr>${rows}</table>`);
}

function ledgerView(): string {
  const executed = store.allRecords().filter((r) => r.status === "executed" || r.status === "execution_failed");
  const rows = executed.map((r) => recordRow(r, false)).join("");
  return layout("Ledger", `
<h2>Ledger</h2>
<p>Agent account: <a href="https://hashscan.io/testnet/account/${esc(cfg.agentAccountId)}">${esc(cfg.agentAccountId)}</a> · every executed movement below links to HashScan.</p>
${executed.length ? `<table><tr><th>When</th><th>Movement</th><th>Decision</th><th>Transaction</th></tr>${rows}</table>` : "<p>No executions yet.</p>"}`);
}

async function readForm(req: import("node:http").IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  try {
    if (req.method === "GET") {
      const html = url.pathname === "/approvals" ? approvalsView()
        : url.pathname === "/audit" ? auditView()
        : url.pathname === "/ledger" ? ledgerView()
        : policyView();
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }
    if (req.method === "POST") {
      const form = await readForm(req);
      if (url.pathname === "/policy") {
        const p = store.policy;
        p.killSwitch = form.get("killSwitch") === "on";
        p.allowedAssets = (form.get("allowedAssets") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
        p.counterpartyAllowlist = (form.get("allowlist") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
        if (form.get("perTx")) p.perTxLimit.HBAR = form.get("perTx")!;
        if (form.get("daily")) p.dailyLimit.HBAR = form.get("daily")!;
        if (form.get("threshold")) p.approvalThreshold.HBAR = form.get("threshold")!;
        store.setPolicy(p, "console edit");
        const policyEvent = store.auditTrail().at(-1);
        if (policyEvent && policyEvent.type === "policy_updated") await gateway.publishAppended(policyEvent);
      } else if (url.pathname === "/approve") {
        await gateway.humanApprove(form.get("id") ?? "", "approved in console");
      } else if (url.pathname === "/reject") {
        await gateway.humanReject(form.get("id") ?? "", "rejected in console");
      }
      res.writeHead(303, { location: url.pathname === "/policy" ? "/" : "/approvals" });
      res.end();
      return;
    }
    res.writeHead(404); res.end("not found");
  } catch (err) {
    res.writeHead(500, { "content-type": "text/plain" });
    res.end(err instanceof Error ? err.message : String(err));
  }
});

server.listen(cfg.consolePort, () => {
  console.log(`Payguard console on http://localhost:${cfg.consolePort} (dryRun=${cfg.dryRun})`);
});
