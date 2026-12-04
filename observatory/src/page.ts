// One self-contained HTML page. No external assets. Unknown values render as empty cells.
import { own } from "./own.js";
import { PAGE_CSS, cell, esc, jsonValue, listCell, rangeCell, renderStatusSection, renderUpgradeSection, row } from "./page-sections.js";
import type { CensusCounts, Snapshot } from "./types.js";

export { PAGE_CSS, esc };

const COUNT_KEYS: (keyof CensusCounts)[] = ["escrows_opened", "escrows_released", "escrows_refunded", "channels_opened", "channels_settled"];

export function renderPage(s: Snapshot): string {
  const out: string[] = [];
  out.push(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>FLOP Observatory</title><style>${PAGE_CSS}</style></head><body>`);
  out.push(`<h1>FLOP Observatory</h1>`);
  out.push(`<p class="note">Read only. Snapshot <code data-k="snapshot.hash">${esc(s.hash)}</code>, seq ${esc(s.seq)}, observed_at <span data-k="snapshot.observed_at">${esc(s.observed_at)}</span>, trust <span data-k="snapshot.trust">${esc(s.trust)}</span>. Blank grey cells mean unknown; none means known empty.</p>`);
  out.push(`<p class="banner">Escrow state is settlement only. It says nothing about output quality.</p>`);

  // Status
  out.push(`<h2>Network status</h2>`);
  out.push(...renderStatusSection(s.status));

  // Runtime upgrade (RULES.md 7.2): its states read as words, and unknown is blank, never absent.
  out.push(`<h2>Runtime upgrade</h2>`);
  out.push(...renderUpgradeSection(s.upgrade ?? null));

  // Escrows
  out.push(`<h2>Escrows</h2><p class="note">Settlement only; says nothing about output quality. Only finalized events on the pinned genesis count. A gateway report is not chain proof.</p>`);
  if (s.escrows.length === 0) out.push(`<p class="note">No escrows in this snapshot.</p>`);
  for (const e of s.escrows) {
    const id = e.escrow_id;
    const ep = `escrow.${id}.`;
    out.push(`<div class="card" data-escrow="${esc(id)}"><table data-section="escrow">`);
    out.push(row(`escrow.${id}.escrow_id`, `<td data-k="escrow.${esc(id)}.escrow_id" data-v="${esc(id)}"><code>${esc(id)}</code></td>`, ep));
    out.push(row(`escrow.${id}.state`, `<td data-k="escrow.${esc(id)}.state" data-v="${esc(e.state)}" class="s-${esc(e.state)}">${esc(e.state)}</td>`, ep));
    out.push(row(`escrow.${id}.observed_at`, cell(`escrow.${id}.observed_at`, e.observed_at), ep));
    out.push(row(`escrow.${id}.trust`, cell(`escrow.${id}.trust`, e.trust), ep));
    out.push(row(`escrow.${id}.finalized_height`, cell(`escrow.${id}.finalized_height`, e.finalized_height), ep));
    out.push(row(`escrow.${id}.evidence`, listCell(`escrow.${id}.evidence`, e.evidence.map((v) => `${v.event} @ ${v.block_number ?? "?"} ${v.block_hash} #${v.event_index}`)), ep));
    out.push(row(`escrow.${id}.notes`, listCell(`escrow.${id}.notes`, e.notes), ep));
    out.push(row(`escrow.${id}.scope`, cell(`escrow.${id}.scope`, e.scope), ep));
    out.push(`</table></div>`);
  }

  // Census
  out.push(`<h2>Census</h2>`);
  const c = s.census;
  if (c === null) {
    out.push(`<div class="card"><table data-section="census">${row("census", cell("census", null))}</table></div>`);
  } else {
    const partial = c.status !== "complete" || !c.complete;
    out.push(`<p data-k="census.status" data-v="${esc(c.status)}" class="${partial ? "partial" : "note"}">${partial ? "PARTIAL: these totals cover only part of the requested range and are not complete." : "Complete: the whole requested range is covered."}</p>`);
    out.push(`<div class="card"><table data-section="census">`);
    out.push(row("census.observed_at", cell("census.observed_at", c.observed_at), "census."));
    out.push(row("census.trust", cell("census.trust", c.trust), "census."));
    out.push(row("census.requested", cell("census.requested", `${c.requested.from_block} to ${c.requested.to_block}`), "census."));
    out.push(row("census.covered", rangeCell("census.covered", c.covered), "census."));
    out.push(row("census.gaps", rangeCell("census.gaps", c.gaps), "census."));
    for (const k of COUNT_KEYS) {
      out.push(row(`census.totals.${k}`, cell(`census.totals.${k}`, own(c.totals, k) ?? null), "census.", partial));
    }
    out.push(row("census.totals_label", cell("census.totals_label", c.totals_label), "census."));
    out.push(row("census.requested_blocks", cell("census.requested_blocks", c.requested_blocks), "census."));
    out.push(row("census.covered_blocks", cell("census.covered_blocks", c.covered_blocks), "census."));
    out.push(row("census.reset_detected", cell("census.reset_detected", c.reset_detected), "census."));
    out.push(row("census.notes", listCell("census.notes", c.notes ?? []), "census."));
    out.push(row("census.pending_unfinalized", cell("census.pending_unfinalized", c.pending_unfinalized), "census."));
    out.push(row("census.duplicates_dropped", cell("census.duplicates_dropped", c.duplicates_dropped), "census."));
    out.push(row("census.excluded_other_genesis", cell("census.excluded_other_genesis", c.excluded_other_genesis), "census."));
    out.push(row("census.malformed_dropped", cell("census.malformed_dropped", c.malformed_dropped), "census."));
    out.push(`</table></div>`);
  }

  // Drift
  out.push(`<h2>Spec drift</h2>`);
  const d = s.drift;
  if (d === null) {
    out.push(`<div class="card"><table data-section="drift">${row("drift", cell("drift", null))}</table></div>`);
  } else {
    out.push(`<div class="card"><table data-section="drift">`);
    out.push(row("drift.observed_at", cell("drift.observed_at", d.observed_at), "drift."));
    out.push(row("drift.trust", cell("drift.trust", d.trust), "drift."));
    out.push(row("drift.genesis", cell("drift.genesis", d.genesis), "drift."));
    out.push(row("drift.finalized_height", cell("drift.finalized_height", d.finalized_height), "drift."));
    out.push(row("drift.runtime_version", cell("drift.runtime_version", d.runtime_version), "drift."));
    out.push(row("drift.spec_source", cell("drift.spec_source", d.spec_source), "drift."));
    out.push(row("drift.runtime_observed_at", cell("drift.runtime_observed_at", d.runtime_observed_at), "drift."));
    out.push(row("drift.matches", cell("drift.matches", d.matches), "drift."));
    out.push(row("drift.mismatches", cell("drift.mismatches", d.mismatches), "drift."));
    out.push(row("drift.unknown", cell("drift.unknown", d.unknown), "drift."));
    out.push(`</table></div>`);
    out.push(`<div class="card"><table data-section="drift"><tr><th data-col="param">param</th><th data-col="spec">spec</th><th data-col="runtime">runtime</th><th data-col="status">status</th><th data-col="note">note</th><th data-col="mapping">mapping</th><th data-col="unit">unit</th><th data-col="expected">expected</th><th data-col="runtime_path">runtime path</th></tr>`);
    d.items.forEach((it, i) => {
      const st2 = it.status === "unknown" ? `<td data-k="drift.${i}.status" data-v="unknown" class="unk" aria-label="unknown"></td>` : cell(`drift.${i}.status`, it.status);
      out.push(`<tr data-row="drift.${i}">${cell(`drift.${i}.param`, it.param)}${cell(`drift.${i}.spec`, jsonValue(it.spec))}${cell(`drift.${i}.runtime`, jsonValue(it.runtime))}${st2}${cell(`drift.${i}.note`, it.note)}${cell(`drift.${i}.mapping`, it.mapping)}${cell(`drift.${i}.unit`, it.unit)}${cell(`drift.${i}.expected`, it.expected)}${cell(`drift.${i}.runtime_path`, it.runtime_path)}</tr>`);
    });
    out.push(`</table></div>`);
  }
  out.push(`</body></html>`);
  return out.join("\n") + "\n";
}
