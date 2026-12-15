// A sampled boundary describes adjacent observations within the supplied interval.
type Reading = {
  channel: string; height: number; hash: string; parent: string;
  value: null | { agent: string; miner: string; opened_at: number; state: { variant: string } };
};
type Row = { pallet: string; name: string; fields: Record<string, unknown>; index: number | null };
type Call = { pallet: string; call: string; signer: string | null; encoding: string };
export interface SampleSource {
  finalized(): Promise<{ height: number; hash: string }>;
  probe(channel: string, height: number): Promise<Reading>;
  block(hash: string): Promise<{ hash: string; events: Row[]; calls: Call[] }>;
}
type Request = { channel: string; start?: number };
type Edge = { from: number; parent: string; height: number; hash: string };
type Result = {
  scope: string; channel: string; probes: Reading[];
  creationBoundary: Edge | null; ackBoundary: Edge | null; boundary: Edge;
  events: Row[]; extrinsics: (Call & { index: number; balances: Row[] })[];
};
function requireSample(ok: unknown, detail: string): asserts ok {
  if (!ok) throw new Error("Incomplete sampled evidence for " + detail);
}
function hash(value: string): boolean {
  return typeof value === "string" && /^0x[0-9a-f]{64}$/.test(value);
}
function height(n: number): boolean {
  return Number.isSafeInteger(n) && n > 0;
}
function phase(r: Reading): number {
  if (r.value === null) return 0;
  switch (r.value.state.variant) {
    case "PendingAck": return 1;
    case "Open": return 2;
    case "Settling":
    case "Closed": return 3;
    default: throw new Error("Unknown sampled channel phase");
  }
}
function ordered(a: Reading, b: Reading): void {
  requireSample(phase(a) <= phase(b), "phase order");
  if (!a.value || !b.value) return;
  requireSample(a.value.agent === b.value.agent && a.value.miner === b.value.miner, "parties");
  const changes = phase(a) === 1 && phase(b) > 1;
  requireSample(changes ? a.value.opened_at <= b.value.opened_at : a.value.opened_at === b.value.opened_at,
    "opening height");
}

export async function readSampledClosures(requests: readonly Request[], source: SampleSource): Promise<Result[]> {
  requireSample(Array.isArray(requests) && requests.length > 0 && requests.length <= 16, "list size");
  const ids = new Set<string>();
  for (const r of requests) {
    requireSample(hash(r.channel) && !ids.has(r.channel), "distinct channel IDs");
    requireSample(r.start === undefined || height(r.start), "lower bound");
    ids.add(r.channel);
  }
  const head = await source.finalized();
  const hashes = new Map<number, string>();
  function rememberHash(n: number, id: string): void {
    requireSample(hash(id) && (!hashes.has(n) || hashes.get(n) === id), "header consistency");
    hashes.set(n, id);
  }
  requireSample(height(head.height), "head height");
  rememberHash(head.height, head.hash);
  const results: Result[] = [];
  for (const { channel, start } of requests) {
    const cache = new Map<number, Reading>();
    async function at(n: number): Promise<Reading> {
      const cached = cache.get(n);
      if (cached) return cached;
      requireSample(cache.size < 92, "probe limit");
      const row = await source.probe(channel, n);
      requireSample(row.channel === channel && row.height === n, "probe identity");
      rememberHash(n, row.hash);
      rememberHash(n - 1, row.parent);
      if (phase(row) !== 0) {
        const v = row.value;
        requireSample(v && height(v.opened_at) && v.opened_at <= n && hash(v.agent) && hash(v.miner), "storage");
      }
      for (const other of cache.values()) {
        if (other.height < n) ordered(other, row);
        else ordered(row, other);
      }
      cache.set(n, row);
      return row;
    }
    const end = await at(head.height);
    requireSample(end.value && phase(end) === 3, "exit at head");
    const left = start ?? end.value.opened_at;
    requireSample(left < end.height && end.height - left <= 2 ** 30, "search interval");
    let low = await at(left);
    async function advance(rank: number): Promise<Edge> {
      let high = end;
      for (let count = 0; high.height - low.height > 1; count++) {
        requireSample(count < 30, "search depth");
        const mid = await at(low.height + Math.floor((high.height - low.height) / 2));
        if (phase(mid) === rank) low = mid;
        else high = mid;
      }
      requireSample(phase(low) === rank && phase(high) > rank && high.parent === low.hash, "adjacent headers");
      const edge = { from: low.height, parent: low.hash, height: high.height, hash: high.hash };
      low = high;
      return edge;
    }
    const creationBoundary = phase(low) === 0 ? await advance(0) : null;
    const ackBoundary = phase(low) === 1 ? await advance(1) : null;
    requireSample(phase(low) === 2, "open bracket");
    const boundary = await advance(2);
    const body = await source.block(boundary.hash);
    requireSample(body.hash === boundary.hash, "body hash");
    const events = body.events.filter(e => e.pallet === "ComputeChannel" && e.fields.channel_id === channel);
    const extrinsics: Result["extrinsics"] = [];
    const indexes = new Set(events.map(e => e.index));
    for (const index of indexes) {
      if (index === null) continue;
      requireSample(Number.isSafeInteger(index) && index >= 0 && index < body.calls.length, "call index");
      const call = body.calls.at(index);
      requireSample(call && call.pallet && call.call && call.encoding, "call data");
      const address = call.encoding === "Id" || call.encoding === "Address32";
      requireSample(address ? call.signer !== null && hash(call.signer) : call.signer === null, "signer encoding");
      const balances = body.events.filter(e => e.pallet === "Balances" && e.index === index);
      extrinsics.push({ index, pallet: call.pallet, call: call.call, signer: call.signer, encoding: call.encoding, balances });
    }
    results.push({ scope: "sampled interval only, gaps may hide changes, node supplied body without a root check",
      channel, probes: Array.from(cache.values()), creationBoundary, ackBoundary, boundary, events, extrinsics });
  }
  return results;
}

// One sampled record per line of result.txt. Operator instructions belong outside the file.
export function sampledResultText(rows: readonly Result[]): string {
  requireSample(Array.isArray(rows) && rows.length > 0, "result list");
  for (const row of rows) requireSample(hash(row?.channel), "result list");
  requireSample(new Set(rows.map(row => row.channel)).size === rows.length, "result list");
  return rows.map(row => JSON.stringify(row, (field, value: unknown) =>
    typeof value === "bigint" ? value.toString() : value
  ) + "\n").join("");
}
