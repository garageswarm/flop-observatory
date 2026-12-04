// Shared self-contained HTML cell, stylesheet, and section builders for FLOP Observatory pages.
import type { NetworkStatus, UpgradeWatch } from "./types.js";

export function esc(v: unknown): string {
  return String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/**
 * Page cells. data-k is the path of the value in the snapshot. Rules (RULES section 5):
 * null is a blank grey cell with no data-v; an empty string shows (empty); true and false show as
 * words; a list carries data-n and an empty list shows none.
 */
export function cell(k: string, v: unknown): string {
  if (v === null || v === undefined) return `<td data-k="${esc(k)}" class="unk"></td>`;
  if (v === "") return `<td data-k="${esc(k)}" data-v="">(empty)</td>`;
  return `<td data-k="${esc(k)}" data-v="${esc(v)}">${esc(v)}</td>`;
}

/** A list cell: data-n is the length, an empty list reads none (known empty, never blank). */
export function listCell(k: string, items: string[]): string {
  if (items.length === 0) return `<td data-k="${esc(k)}" data-n="0">none</td>`;
  const t = items.join("; ");
  return `<td data-k="${esc(k)}" data-n="${items.length}" data-v="${esc(t)}">${esc(t)}</td>`;
}

export function rangeCell(k: string, rs: { from_block: number; to_block: number }[]): string {
  if (rs.length === 0) return `<td data-k="${esc(k)}" data-n="0">none</td>`;
  const t = rs.map((r) => `${r.from_block}-${r.to_block}`).join(", ");
  return `<td data-k="${esc(k)}" data-n="${rs.length}" data-v="${esc(t)}">${esc(t)}</td>`;
}

/** Health cell: unknown is a blank grey cell with data-v="unknown", never ok. */
export function healthCell(k: string, h: string | null): string {
  if (h === null || h === "unknown") return `<td data-k="${esc(k)}" data-v="unknown" class="unk" aria-label="unknown"></td>`;
  return `<td data-k="${esc(k)}" data-v="${esc(h)}" class="h-${esc(h)}">${esc(h)}</td>`;
}

/** Arbitrary JSON value (drift spec and runtime): null is blank, strings as written, others as JSON. */
export function jsonValue(x: unknown): unknown {
  return x === null || x === undefined ? null : typeof x === "string" || typeof x === "boolean" || typeof x === "number" ? x : JSON.stringify(x);
}

/**
 * A labeled row: one th and one td. The th carries data-for, equal to the td's data-k, and its text is the
 * key without its prefix, dots and underscores read as spaces (RULES section 5). A bare key reads as itself.
 */
export function row(key: string, td: string, prefix = "", partial = false): string {
  const label = (partial ? "partial " : "") + key.slice(prefix.length).replace(/[._]/g, " ");
  return `<tr><th scope="row" data-for="${esc(key)}">${esc(label)}</th>${td}</tr>`;
}

/** The one stylesheet. scripts/consistency.mjs fails a page that carries any other. */
export const PAGE_CSS = `
:root{--bg:#fbfbf8;--fg:#1c1d1f;--mut:#62666d;--line:#d9d9d2;--card:#fff;--ok:#1b7f4b;--bad:#b42318;--warn:#9a6700;--unk:#e9e9e4}
@media (prefers-color-scheme:dark){:root{--bg:#141517;--fg:#e8e8e6;--mut:#9a9fa8;--line:#34363b;--card:#1c1e21;--ok:#4cc38a;--bad:#ff7b72;--warn:#e3b341;--unk:#2a2c30}}
*{box-sizing:border-box}body{margin:0;padding:16px;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,sans-serif;max-width:980px;margin-inline:auto}
h1{font-size:1.4rem;margin:.2em 0}h2{font-size:1.1rem;margin:1.6em 0 .4em}
.card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:12px 14px;margin:10px 0;overflow-x:auto}
table{border-collapse:collapse;width:100%}th,td{border-bottom:1px solid var(--line);padding:5px 8px;text-align:left;vertical-align:top;word-break:break-word}
th[scope=row]{color:var(--mut);font-weight:500;width:34%}code{font:13px ui-monospace,monospace}
td.unk{background:var(--unk)}.h-ok,.s-claimed,.s-funded{color:var(--ok)}.h-down,.s-refunded{color:var(--bad)}.h-degraded,.s-unverified{color:var(--warn)}
.note{color:var(--mut);font-size:.9rem}.banner{border-left:4px solid var(--warn);padding:6px 10px;background:var(--card)}
.partial{color:var(--warn);font-weight:600}
`;

/** Renders the `<div class="card"><table data-section="status">...</table></div>` rows. */
export function renderStatusSection(st: NetworkStatus): string[] {
  const out: string[] = [];
  out.push(`<div class="card"><table data-section="status">`);
  out.push(row("status.observed_at", cell("status.observed_at", st.observed_at), "status."));
  out.push(row("status.trust", cell("status.trust", st.trust), "status."));
  out.push(row("status.genesis.pinned", cell("status.genesis.pinned", st.genesis.pinned), "status."));
  out.push(row("status.genesis.faucet", cell("status.genesis.faucet", st.genesis.faucet), "status."));
  out.push(row("status.genesis.rpc", cell("status.genesis.rpc", st.genesis.rpc), "status."));
  out.push(row("status.reset_detected", cell("status.reset_detected", st.reset_detected), "status."));
  out.push(row("status.conflicts", listCell("status.conflicts", st.conflicts), "status."));
  out.push(row("status.finalized_height", cell("status.finalized_height", st.finalized_height), "status."));
  out.push(row("status.finalized_hash", cell("status.finalized_hash", st.finalized_hash), "status."));
  out.push(row("status.best_height", cell("status.best_height", st.best_height), "status."));
  out.push(row("status.finality_lag", cell("status.finality_lag", st.finality_lag), "status."));
  out.push(row("status.runtime_version", cell("status.runtime_version", st.runtime_version), "status."));
  for (const [svc, x] of [["rpc", st.rpc], ["gateway", st.gateway], ["faucet", st.faucet]] as const) {
    out.push(row(`status.${svc}.health`, healthCell(`status.${svc}.health`, x.health), "status."));
    out.push(row(`status.${svc}.http`, cell(`status.${svc}.http`, x.http), "status."));
    out.push(row(`status.${svc}.detail`, cell(`status.${svc}.detail`, x.detail), "status."));
    out.push(row(`status.${svc}.observed_at`, cell(`status.${svc}.observed_at`, x.observed_at), "status."));
  }
  out.push(row("status.rpc.stale", cell("status.rpc.stale", st.rpc.stale), "status."));
  out.push(row("status.faucet.ready", cell("status.faucet.ready", st.faucet.ready), "status."));
  out.push(`</table></div>`);
  return out;
}

/** Renders the `<div class="card"><table data-section="upgrade">...</table></div>` rows. */
export function renderUpgradeSection(u: UpgradeWatch | null): string[] {
  if (u === null) {
    return [`<div class="card"><table data-section="upgrade">${row("upgrade", cell("upgrade", null))}</table></div>`];
  }
  const state = (k: string, v: string) => (v === "unknown" ? `<td data-k="${esc(k)}" data-v="unknown" class="unk" aria-label="unknown"></td>` : cell(k, v));
  const out: string[] = [];
  out.push(`<div class="card"><table data-section="upgrade">`);
  out.push(row("upgrade.observed_at", cell("upgrade.observed_at", u.observed_at), "upgrade."));
  out.push(row("upgrade.trust", cell("upgrade.trust", u.trust), "upgrade."));
  out.push(row("upgrade.at.hash", cell("upgrade.at.hash", u.at.hash), "upgrade."));
  out.push(row("upgrade.at.number", cell("upgrade.at.number", u.at.number), "upgrade."));
  out.push(row("upgrade.executing.state", state("upgrade.executing.state", u.executing.state), "upgrade."));
  out.push(row("upgrade.executing.spec_name", cell("upgrade.executing.spec_name", u.executing.spec_name), "upgrade."));
  out.push(row("upgrade.executing.spec_version", cell("upgrade.executing.spec_version", u.executing.spec_version), "upgrade."));
  out.push(row("upgrade.executing.detail", cell("upgrade.executing.detail", u.executing.detail), "upgrade."));
  out.push(row("upgrade.authorized.state", state("upgrade.authorized.state", u.authorized.state), "upgrade."));
  out.push(row("upgrade.authorized.bytes", cell("upgrade.authorized.bytes", u.authorized.bytes), "upgrade."));
  out.push(row("upgrade.authorized.length", cell("upgrade.authorized.length", u.authorized.length), "upgrade."));
  out.push(row("upgrade.authorized.sha256", cell("upgrade.authorized.sha256", u.authorized.sha256), "upgrade."));
  out.push(row("upgrade.authorized.detail", cell("upgrade.authorized.detail", u.authorized.detail), "upgrade."));
  out.push(row("upgrade.compared_with", cell("upgrade.compared_with", u.compared_with), "upgrade."));
  out.push(row("upgrade.executing_changed", cell("upgrade.executing_changed", u.executing_changed), "upgrade."));
  out.push(row("upgrade.authorization_appeared", cell("upgrade.authorization_appeared", u.authorization_appeared), "upgrade."));
  out.push(`</table></div>`);
  return out;
}
