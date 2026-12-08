// The whole decoder shape derived a second way, from the reference decoder's own parse of the
// metadata (polkadot-api, tests only), with a namer and a type closure of its own: nothing here
// calls src/scale. A test holds each reviewed shape file to it, so the shape the decoder pins is
// the one an independent reader of the same metadata finds. It covers the first shape and spec
// 1014020. Each pallet, entry and constant it reads is named here by hand: those of the first
// shape, ModelRegistry.MarketStates on spec 1014038, the entries decoder-shape@3 adds, the
// entries, the constants and the absent form decoder-shape@4 adds, and the pallet Aleph and its
// entry LastFinalized, which decoder-shape@5 adds. Their types it finds in the metadata itself.
import { getDynamicBuilder, getLookupFn } from "@polkadot-api/metadata-builders";
import { decAnyMetadata, unifyMetadata } from "@polkadot-api/substrate-bindings";

/** The shape of these metadata bytes, as the reference reads them, in the shape file's form before it is written. */
export function referenceShape(metadata: Uint8Array) {
  const REF = decAnyMetadata(metadata);
  const BUILDER = getDynamicBuilder(getLookupFn(unifyMetadata(REF)));
  if (REF.metadata.tag !== "v14") throw new Error("not v14");
  const v14 = REF.metadata.value;
  const lk = v14.lookup;
  const name = (id: number): string => {
    const t = lk[id];
    if (t === undefined) throw new Error(`no type ${id}`);
    const d = t.def;
    if (d.tag === "primitive") return d.value.tag;
    if (t.path.length > 0) {
      const ps = t.params.filter((p) => p.type !== undefined).map((p) => name(p.type as number));
      return `${t.path.at(-1)}${ps.length ? `<${ps.join(", ")}>` : ""}#${id}`;
    }
    if (d.tag === "sequence") return `Vec<${name(d.value)}>`;
    if (d.tag === "array") return `[${name(d.value.type)}; ${d.value.len}]`;
    if (d.tag === "tuple") return `(${d.value.map(name).join(", ")})`;
    if (d.tag === "compact") return `Compact<${name(d.value)}>`;
    return `${d.tag}#${id}`;
  };
  const HASH: Record<string, string> = { Blake2128: "Blake2_128", Blake2256: "Blake2_256", Blake2128Concat: "Blake2_128Concat", Twox128: "Twox128", Twox256: "Twox256", Twox64Concat: "Twox64Concat", Identity: "Identity" };
  const fields = (fs: { name?: string; type: number }[]) => fs.map((f) => ({ name: f.name ?? null, type: name(f.type) }));
  const variants = (id: number) => {
    const d = lk[id]?.def;
    if (d?.tag !== "variant") throw new Error("not a variant");
    return d.value.map((v) => ({ fields: fields(v.fields), index: v.index, name: v.name }));
  };
  const composite = (id: number) => {
    const d = lk[id]?.def;
    if (d?.tag !== "composite") throw new Error("not a composite");
    return d.value;
  };
  const pallet = (n: string) => v14.pallets.find((p) => p.name === n);
  const entry = (p: string, e: string) => {
    const x = pallet(p)?.storage?.items.find((i) => i.name === e);
    if (x === undefined) throw new Error("no entry");
    const map = x.type.tag === "map";
    return {
      default: x.fallback,
      hashers: map ? (x.type.value as { hashers: { tag: string }[] }).hashers.map((h) => HASH[h.tag]) : [],
      key: map ? name((x.type.value as { key: number }).key) : null,
      modifier: x.modifier === 0 ? "Optional" : "Default",
      value: name(map ? (x.type.value as { value: number }).value : (x.type.value as number)),
      valueId: map ? (x.type.value as { value: number }).value : (x.type.value as number),
      keyId: map ? [(x.type.value as { key: number }).key] : [],
    };
  };
  const strip = ({ valueId, keyId, ...rest }: ReturnType<typeof entry>) => rest;
  /** An entry @4 adds, or the absent form when this runtime's pallet holds no entry of that name. */
  const maybe = (p: string, e: string) => (pallet(p)?.storage?.items.some((i) => i.name === e) ? entry(p, e) : null);
  // The closure of types, walked over the reference's lookup on its own.
  const describe = (id: number): { desc: Record<string, unknown>; names: number[] } => {
    const t = lk[id];
    if (t === undefined) throw new Error(`no type ${id}`);
    const d = t.def;
    const base = { kind: d.tag, path: t.path };
    const params = t.params.flatMap((p) => (p.type === undefined ? [] : [p.type as number]));
    if (d.tag === "primitive") return { desc: { ...base, primitive: d.value.tag }, names: params };
    if (d.tag === "composite") return { desc: { ...base, fields: fields(d.value) }, names: [...params, ...d.value.map((f) => f.type)] };
    if (d.tag === "variant") return { desc: { ...base, variants: d.value.map((v) => ({ fields: fields(v.fields), index: v.index, name: v.name })) }, names: [...params, ...d.value.flatMap((v) => v.fields.map((f) => f.type))] };
    if (d.tag === "sequence") return { desc: { ...base, element: name(d.value) }, names: [...params, d.value] };
    if (d.tag === "array") return { desc: { ...base, element: name(d.value.type), len: d.value.len }, names: [...params, d.value.type] };
    if (d.tag === "tuple") return { desc: { ...base, types: d.value.map(name) }, names: [...params, ...d.value] };
    if (d.tag === "compact") return { desc: { ...base, type: name(d.value) }, names: [...params, d.value] };
    throw new Error(`a ${d.tag} in the closure`);
  };
  const closure = (roots: number[]) => {
    const seen = new Set<number>();
    const out: Record<string, unknown> = {};
    const queue = [...roots];
    while (queue.length > 0) {
      const id = queue.shift() as number;
      if (seen.has(id)) continue;
      seen.add(id);
      const { desc, names } = describe(id);
      out[name(id)] = desc;
      queue.push(...names);
    }
    return out;
  };
  const cc = pallet("ComputeChannel");
  const sys = pallet("System");
  const events = entry("System", "Events");
  const seq = lk[events.valueId]?.def;
  if (seq?.tag !== "sequence") throw new Error("not a list");
  const upgrade = entry("System", "LastRuntimeUpgrade");
  const channels = entry("ComputeChannel", "Channels");
  const channel = composite(channels.valueId);
  const state = channel.find((f) => f.name === "state");
  const fsk = pallet("FlopSessionKeys");
  const sessions = entry("FlopSessionKeys", "Sessions");
  const nonces = entry("FlopSessionKeys", "SessionNonces");
  const breakers = entry("FlopSessionKeys", "CircuitBreakers");
  // The entries decoder-shape@3 adds, each pallet's section and each entry's key by hand.
  const added: [section: string, pallet: string, [key: string, entry: string][]][] = [
    ["system", "System", [["account", "Account"]]],
    ["compute_channel", "ComputeChannel", [["failed_acks", "FailedAcks"], ["channel_authored_opened_at", "ChannelAuthoredOpenedAt"]]],
    ["flop_session_keys", "FlopSessionKeys", [["delegate_sessions", "DelegateSessions"]]],
    ["model_registry", "ModelRegistry", [["models", "Models"], ["measured_roots", "MeasuredRoots"], ["allowed_decode_policies", "AllowedDecodePolicies"]]],
    ["miner_staking", "MinerStaking", [["miners", "Miners"]]],
    ["hw_calibration", "HwCalibration", [["calibration_versions", "CalibrationVersions"], ["last_initial_calibration", "LastInitialCalibration"]]],
  ];
  // The entries decoder-shape@4 adds, by hand; an entry the runtime does not hold is { absent: true }.
  const added4: [section: string, pallet: string, [key: string, entry: string][]][] = [
    ["compute_channel", "ComputeChannel", [["miner_capacity_reservation_rate", "MinerCapacityReservationRate"], ["miner_capacity_reservations", "MinerCapacityReservations"], ["channel_calibration_snapshots", "ChannelCalibrationSnapshots"], ["channel_decode_policies", "ChannelDecodePolicies"]]],
    ["flop_session_keys", "FlopSessionKeys", [["session_count", "SessionCount"], ["rotation_history", "RotationHistory"]]],
    ["model_registry", "ModelRegistry", [["models_by_miner", "ModelsByMiner"]]],
    ["hw_calibration", "HwCalibration", [["benchmark_burst_caps", "BenchmarkBurstCaps"]]],
  ];
  const versionConstant = sys?.constants.find((c) => c.name === "Version");
  const version = BUILDER.buildConstant("System", "Version").dec(versionConstant?.value ?? "0x") as { spec_name: string; spec_version: number };
  if (version.spec_name === "tzkv-runtime" && version.spec_version === 1014038)
    added.find(([section]) => section === "model_registry")![2].push(["market_states", "MarketStates"]);
  const hasTestnetVoucher = version.spec_name === "flop-testnet" && Number.isSafeInteger(version.spec_version) && version.spec_version >= 1014042 && version.spec_version <= 0xffffffff;
  // The constants decoder-shape@4 states, each pallet's section and each constant's key and name by
  // hand. Each one's type name and value bytes come from the metadata, or { absent: true } when the
  // pallet holds no constant of that name.
  const constants4: [section: string, pallet: string, [key: string, constant: string][]][] = [
    ["compute_channel", "ComputeChannel", [["unconsented_reservation_tariff", "UnconsentedReservationTariff"], ["base_per_turn", "BasePerTurn"], ["max_settlement_turns", "MaxSettlementTurns"], ["max_unconsented_session_blocks", "MaxUnconsentedSessionBlocks"], ["ack_window", "AckWindow"], ["max_capacity_reservations_per_miner", "MaxCapacityReservationsPerMiner"]]],
    ["flop_session_keys", "FlopSessionKeys", [["circuit_breaker_period", "CircuitBreakerPeriod"], ["circuit_breaker_max_txs", "CircuitBreakerMaxTxs"], ["circuit_breaker_max_spend", "CircuitBreakerMaxSpend"], ["max_session_duration", "MaxSessionDuration"]]],
    ["hw_calibration", "HwCalibration", [["calibration_lease_blocks", "CalibrationLeaseBlocks"]]],
    ...(hasTestnetVoucher ? ([["balances", "Balances", [["existential_deposit", "ExistentialDeposit"]]], ["ledger", "Ledger", [["max_instruments", "MaxInstruments"]]]] as [string, string, [string, string][]][]) : []),
  ];
  const constantOf = (p: string, c: string) => pallet(p)?.constants.find((x) => x.name === c) ?? null;
  const constantTypes = constants4.flatMap(([, p, cs]) => cs.flatMap(([, c]) => {
    const x = constantOf(p, c);
    return x === null ? [] : [x.type];
  }));
  const constantsPart = Object.fromEntries(
    constants4.map(([section, p, cs]) => [
      section,
      {
        constants: Object.fromEntries(
          cs.map(([k, c]) => {
            const x = constantOf(p, c);
            return [k, x === null ? { absent: true } : { type: name(x.type), value: x.value }];
          }),
        ),
      },
    ]),
  );
  const added4Entries = added4.flatMap(([, p, es]) => es.flatMap(([, e]) => {
    const x = maybe(p, e);
    return x === null ? [] : [x];
  }));
  // The pallet and the entry decoder-shape@5 adds, by hand: the pallet's section with its
  // index and storage prefix, and the entry, or { absent: true } when the pallet holds no entry of
  // that name. A runtime that does not hold the pallet, or holds no storage of it, has no such shape.
  const added5: [section: string, pallet: string, [key: string, entry: string][]][] = [
    ["aleph", "Aleph", [["last_finalized", "LastFinalized"]]],
    ...(hasTestnetVoucher
      ? ([
          ["transaction_payment", "TransactionPayment", [["next_fee_multiplier", "NextFeeMultiplier"]]],
          ["balances", "Balances", []],
          ["assets", "Assets", [["asset", "Asset"], ["account", "Account"], ["metadata", "Metadata"]]],
          ["holder", "Holder", [["balances_on_hold", "BalancesOnHold"]]],
          ["ledger", "Ledger", [["instruments", "Instruments"]]],
          ["campaign", "Campaign", [["campaign", "Campaign"], ["observed_time", "ObservedTime"]]],
          ["retained_bootstrap", "RetainedBootstrap", [["configuration", "Configuration"], ["bootstrapped_at", "BootstrappedAt"]]],
          ["retained_mint", "RetainedMint", [["cutoff", "Cutoff"]]],
          ["timestamp", "Timestamp", [["now", "Now"]]],
          ["emergency_pause", "EmergencyPause", [["global_pause", "GlobalPause"], ["paused_pallets", "PausedPallets"]]],
        ] as [string, string, [string, string][]][])
      : []),
  ];
  const added5Entries = added5.flatMap(([, p, es]) => es.flatMap(([, e]) => {
    const x = maybe(p, e);
    return x === null ? [] : [x];
  }));
  const sections5 = Object.fromEntries(
    added5.map(([section, p, es]) => {
      const x = pallet(p);
      if (x?.storage === undefined) throw new Error(`no storage of the pallet ${p}`);
      const out: Record<string, unknown> = { index: x.index, storage_prefix: x.storage.prefix };
      for (const [k, e] of es) {
        const y = maybe(p, e);
        out[k] = y === null ? { absent: true } : strip(y);
      }
      Object.assign(out, constantsPart[section] ?? {});
      return [section, out];
    }),
  );
  const addedEntries = [...added.flatMap(([, p, es]) => es.map(([, e]) => entry(p, e))), ...added4Entries, ...added5Entries];
  const sectionOf = (section: string, p: string, es: [string, string][]) => {
    const x = pallet(p);
    const four = added4.find(([s]) => s === section)?.[2] ?? [];
    const out: Record<string, unknown> = Object.fromEntries(es.map(([k, e]) => [k, strip(entry(p, e))]));
    for (const [k, e] of four) {
      const y = maybe(p, e);
      out[k] = y === null ? { absent: true } : strip(y);
    }
    Object.assign(out, constantsPart[section] ?? {});
    if (["model_registry", "miner_staking", "hw_calibration"].includes(section)) Object.assign(out, { index: x?.index, storage_prefix: x?.storage?.prefix });
    return out;
  };
  const more = Object.fromEntries(added.map(([section, p, es]) => [section, sectionOf(section, p, es)]));
  const mine = {
    ...sections5,
    compute_channel: {
      channel_states: variants(state?.type ?? -1),
      channels: { ...strip(channels), fields: fields(channel) },
      ...more.compute_channel,
      events: variants(cc?.events ?? -1),
      index: cc?.index,
      storage_prefix: cc?.storage?.prefix,
    },
    flop_session_keys: {
      circuit_breakers: strip(breakers),
      index: fsk?.index,
      storage_prefix: fsk?.storage?.prefix,
      session_nonces: strip(nonces),
      sessions: strip(sessions),
      ...more.flop_session_keys,
    },
    hw_calibration: more.hw_calibration,
    miner_staking: more.miner_staking,
    model_registry: more.model_registry,
    schema: "flop-observatory/decoder-shape@5",
    spec_name: version.spec_name,
    spec_version: version.spec_version,
    system: {
      events: { ...strip(events), record: fields(composite(seq.value)) },
      index: sys?.index,
      storage_prefix: sys?.storage?.prefix,
      last_runtime_upgrade: { ...strip(upgrade), fields: fields(composite(upgrade.valueId)) },
      version: name(versionConstant?.type ?? -1),
      ...more.system,
    },
    types: closure([events.valueId, upgrade.valueId, channels.valueId, ...channels.keyId, versionConstant?.type ?? -1, ...[sessions, nonces, breakers, ...addedEntries].flatMap((e) => [e.valueId, ...e.keyId]), ...constantTypes]),
  };
  return mine;
}
