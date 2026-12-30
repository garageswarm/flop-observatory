# FLOP Observatory

Check a payment on the FLOP test network (testnet) from a saved copy of one block, on your own machine. Or inspect saved status, escrow and event data from the FLOP development network (devnet).

Current capabilities are exact integer payment receipts, missing block channel close lookup, and fail closed UNKNOWN verdicts offline.

## Verify the bundled fixture offline

From the `observatory` directory, with Node.js 22.18 or later, run this one command. It checks the shipped recording `fixtures/payment-456258-with-channel`. The script compares the digest of every file in that recording to the digest pinned in the script. It compares the calls in each of the four request lists to the calls pinned in the script. It does not install packages, does not build, and does not contact a network. A match prints `FIXTURE MATCH`. Any other result is a refusal.

```sh
node scripts/verify-bundled-fixture.mjs
```

This command checks the bytes of the bundled fixture and the calls in the four request lists. It does not decide whether a payment was paid. Later sections show the build that prints a receipt from a saved recording.

## Contents

- [Verify the bundled fixture offline](#verify-the-bundled-fixture-offline)
- [Safety and Claim Boundaries](#safety-and-claim-boundaries)
- [Check your own job](#check-your-own-job)
- [Try a payment check](#try-a-payment-check)
- [Commands](#commands)
- [Job reconciliation](#job-reconciliation)
- [Saved payment records and retries](#saved-payment-records-and-retries)
- [Live network status](#live-network-status)
- [Recordings](#recordings)
- [Decoder](#decoder)
- [Published readings](#published-readings)
- [Rules](#rules)
- [Layout](#layout)
- [Offline recording reader](#offline-recording-reader)
- [Channel cost](#channel-cost)
- [Miner board](#miner-board)
- [Payment check](#payment-check)
- [Public static page builder (testnet default)](#public-static-page-builder-testnet-default)
- [Compare a settlement with the recorded fee split](#compare-a-settlement-with-the-recorded-fee-split)
- [Read the fee level of a recorded testnet block](#read-the-fee-level-of-a-recorded-testnet-block)
- [Runtime 1014047](#runtime-1014047)
- [Voucher evidence on FLOP testnet (Release 6)](#voucher-evidence-on-flop-testnet-release-6)
- [Finding the details for your own payment (Release 9)](#finding-the-details-for-your-own-payment-release-9)
- [Replay the runtime 1014049 note](#replay-the-runtime-1014049-note)

## Safety and Claim Boundaries

Each row names the file or test that makes the claim true.

| Claim | File or test |
| --- | --- |
| Keyless | `src/payment-check.ts` has no key, wallet, seed, or sign handling. `test/first-five-minutes.test.ts` rejects a documented command that adds a key flag. |
| Read only | `test/record-payment.test.ts` keeps the read only RPC method list and expects zero socket sends when a write method is offered. `src/payment-check.ts` writes no file. |
| Exact 18 decimal integers | `src/units.ts` exports `NATIVE_TOKEN_DECIMALS` as 18. `test/fee-level.test.ts` requires that constant to equal the token decimals recorded in the testnet anchor. `test/payment-check.test.ts` rejects a fraction past that scale. |
| Pinned runtime | `test/runtime-testnet-1014042-reader.test.ts` refuses an unreviewed runtime and does not open a missing shape file. |
| UNKNOWN fail closed | `test/payment-unknown-reasons.test.ts` requires a missing miner amount to print UNKNOWN with a reason. `test/payment-check.test.ts` leaves a channel missing from the tape as null rather than a zero amount. |
| Zero telemetry | `test/payment-delivery-link.test.ts` requires the checker and the receipt reader to import no transport and to record zero network attempts. `scripts/verify-bundled-fixture.mjs` imports no network module. |
| An x402 authorization with no settle is finished false and `settlement_pending`. An x402 settle is finished `UNKNOWN` and `finality`. Neither is finished true. | `test/x402.test.ts` |
| A Tempo charge or session alone is finished `UNKNOWN` and `finality`. A Tempo proof keeps finished false and `proof-no-payment`. | `test/tempo.test.ts` |
| The Tempo module and the Tempo command are scanned for no network import of the named kinds. | `test/tempo.test.ts` |
| The x402 module and the x402 command are scanned for no network import of the named kinds, and the import list is pinned. | `test/x402.test.ts` |
| The verdict command and its module import only the listed modules. | `test/verdict-command.test.ts` |
| The retry command and its module import only the listed modules. | `test/retry-command.test.ts` |
| A purchase with any x402 or Tempo attempt is `HOLD`. | `test/retry-command.test.ts` |

## Check your own job

You need Node.js 22.18 or later and npm. If you do not have them, install Node.js 22.18 or later from the Node.js project's own website, which installs npm with it. Run these commands in order, keeping the flag names `--height`, `--channel`, `--amount`, and `--out` and replacing their values with your own block height (the block where your channel was settled), 32-byte channel ID (`0x` plus 64 lower case hex digits), expected miner payout in FLOP, the network's token (optional; omit `--amount` and its value to check the recording without comparing against a caller amount), and a new output folder. `record-payment` makes read-only RPC calls to the testnet node at `wss://testnet.flop.network`, the only address it calls, and writes the recorded bundle to `job-456258` (it holds no key, signs nothing, and spends nothing). `check-payment` reads that local folder and writes nothing.

Run this block inside `observatory` (from the repository root, first run `cd observatory`); add `--voucher yes` to `record-payment` to include voucher storage reads for voucher evidence. `record-payment` also accepts `--rpc wss://testnet.flop.network` (the default and only accepted endpoint) and optional `--source-sha <revision>` to record a source revision label as provenance.

```sh
npm ci
npm run build
node dist/cli.js record-payment --height 456258 --channel 0xb9cf90c5cbe33c93aa50e8d97bb270efb78a38e130cfa8ff4095f572aea7f6ba --out job-456258
node dist/cli.js check-payment --recording job-456258 --channel 0xb9cf90c5cbe33c93aa50e8d97bb270efb78a38e130cfa8ff4095f572aea7f6ba --amount 2.975 --format text
```


The sample values are one real job on the test network, shown so you can see their shape: block 456258, its channel ID, and 2.975 FLOP, the miner payout that job settled. `job-456258` is only a folder name, and any new folder works. The same job's recording ships in this package's fixtures folder, as `payment-456258-with-channel`. This package does not look up a height or a channel ID for you. They come from your own record of the job.

The answer cites the chain's own names, so you can find each figure again in the chain's records. Read a name like `ComputeChannel.Settled` as a part of the chain and a record in it: `ComputeChannel` is the part that runs payment channels, and `Settled` is the event it writes when a channel is settled. `System.Events` is the list of events in one block. A name in lower case with an underscore, such as `chain_getHeader`, is a question this tool asked the node. `Balances.Transfer` is a token transfer between two accounts. A `PalletId` is the fixed ID of one part of the chain, and that part's escrow account is derived from it.

`check-payment` prints JSON by default; pass `--format text` to print the line-by-line receipt explained below. In JSON, `status: "settled"` means one `ComputeChannel.Settled` event appeared in that single recorded block (it does not by itself identify the buyer or prove an escrow transfer), and `status: "not seen"` means no such event appeared in that one block. If a payment tool gave you a receipt file in the `justweight-receipt/1` format, you may pass it with `--receipt <file>` to append `Receipt schema`, `Receipt claim`, and `Receipt note` lines comparing claims backed by recorded calls (`seq`) while leaving unrecorded claims as `receipt's word only`, null fields as `UNKNOWN`, `complete` as `false`, and every chain fact unchanged. If you have no such file, leave `--receipt` out.

Read the answer across these parts. A figure marked raw is in the token's smallest unit: `1 FLOP = 1000000000000000000` raw units, a 1 followed by 18 zeros.

### Block and context

- `Channel`: the 32-byte channel ID you asked for.
- `Recorded block`: block height and hash from `chain_getHeader.number` and `System.Events`.
- `Runtime`: spec name and version that executed the block, paired with parent state metadata.
- `Escrow account`: the payment channel part's escrow account, derived from `ComputeChannel.PalletId` in parent metadata.

### Who paid

- `Buyer`: the `agent` account from `ComputeChannel.Channels` at the block's parent hash (or `ChannelOpened` in the same block), or `UNKNOWN` with its reason when neither is recorded.
- `Miner`: the `miner` account from `ComputeChannel.Channels` at the block's parent hash (or `ChannelOpened` in the same block), or `UNKNOWN` with its reason when neither is recorded.
- `Issuance asset` and `Issuances`: each `Assets.Issued` or `Ledger.Issued` event in the settlement extrinsic (adjacent matching events count once as `[paired]`, while unmatched events list once as `[unpaired]`), with asset ID, beneficiary, role (`buyer`, `miner`, `another account`, or `UNKNOWN` with reason) judged only from the parent channel record, and raw units (`Issuances none` if none occurred in the extrinsic, or `Issuances UNKNOWN` if the settlement extrinsic is missing or shared).
- `Transaction fee payer` and `Transaction fee payer role`: the `who` account on `TransactionPayment.TransactionFeePaid` in the settlement extrinsic, and that payer's role (`buyer`, `miner`, `another account`, or `UNKNOWN` with reason) judged only from the parent channel record.

### What it cost

- `Escrow (raw)`: opening escrow deposit read from the parent channel record (`ComputeChannel.Channels` at the parent hash, or same-block `ChannelOpened` plus any valid `EscrowToppedUp` in that block). It cites the parent channel record and is not an amount left after the block.
- `Reported miner amount`: `ComputeChannel.Settled.miner_paid` reported by the settlement event, or `UNKNOWN` if no settlement event occurred.
- `Miner payout (raw)`: amount supported by a unique `Balances.Transfer` from the runtime escrow account to the recorded `Miner` in the settlement extrinsic, or `UNKNOWN` with its reason if no unique transfer is proved.
- `Reported refund amount` and `Refund (raw)`: refunded amount reported by `TimedOutRefunded` or `DegradedRefunded` and its matching unique escrow-to-buyer `Balances.Transfer`, or `UNKNOWN` with its reason when no refund event occurred in that block.
- `Gross settlement (raw)`: sum of `Settled.miner_paid`, `ValidatorFeeAccrued.amount`, `AuditFeeEarmarked.amount`, and `Settled.burned`, shown only when all four appear in the settlement extrinsic.
- `validator fee (raw)`, `audit earmark fee (raw)`, `transaction fee (raw)`, and `Fees`: raw fee amounts from the settlement extrinsic (`Fees UNKNOWN (no attributable fee recorded)` if none). `ValidatorFeeAccrued` and `AuditFeeEarmarked` events have no payer field; a fee not listed is unknown, never `0`.
- `Expected miner payout (raw)`: your `--amount` converted to raw units (`(caller input)`), or `UNKNOWN (no --amount given)` (`null` in JSON) when `--amount` is omitted; `--amount` is the caller's expected miner payout, not the measured cost.
- `Verified miner transfer matches caller amount`: when `--amount` is given, `true` or `false` comparing `Miner payout (raw)` against `Expected miner payout (raw)`, or `UNKNOWN (missing verified miner transfer)` when no unique transfer to the miner is proved; when `--amount` is omitted, `UNKNOWN (no --amount given)` (`null` in JSON) even if no transfer to the miner is proved (check `Miner payout (raw)` for the transfer reason).

### What was delivered as far as the chain says

- `Measured compute (GN)`: `ComputeChannel.Settled.aggregate_gn`, the chain's recorded compute figure for that settlement (or `UNKNOWN` if no `Settled` event occurred). GN is the chain's own name for that unit of compute; no file in this package says what the letters stand for.
- This check reads one block and says nothing about what the miner delivered, output quality, or whether the payer was right to pay.
- `Cooperative settlement` (`cooperative` in JSON): `true` or `false` from `ComputeChannel.Settled.cooperative`, citing `System.Events` `seq` and event index, or `UNKNOWN` with reason if missing; not an output proof.
- `Transcript commitment` (`transcriptCommitment` in JSON, when parent channel read is recorded): decoded from `ComputeChannel.Channels.transcript_ref` at the block hash (`present` with 32-byte commitment hash and retention `Ephemeral` or `Leased`, `absent` when `None`, or `UNKNOWN` with reason).
- `Output delivery` (`delivery` in JSON): always `unlinked`, with reason (noting whether a commitment was written or `transcript_ref` is `None`, and that chain events do not prove what bytes the buyer received) and the least evidence (32-byte commitment preimage rule). Never claims receipt of output bytes and never rules on spending.

### What stays UNKNOWN and why

- `Channel after block:` (`channelAfter` in JSON): decodes `ComputeChannel.Channels` at the block's own hash when recorded, printing `record present`, `state` (such as `Closed`), and `opening deposit` (`openingDepositRaw` in JSON), while `remaining reserved` (`stillReserved` in JSON) stays `UNKNOWN` (`null`) with the reason that the record's escrow field is the opening deposit and does not fall on settle (never subtracting and never calling an amount free; when the block-hash channel read is absent, it stays `UNKNOWN`).
- Spender's ledger inputs (`channelAfter.state`, `atOrUnderFinalizedHead`, `grossSettlementRaw`): the checker does not rule on whether the next worker may spend; a spender's ledger reads those three chain facts alongside `UNKNOWN`, treating any `UNKNOWN` value as unproved rather than permission to spend.
- `Scoring evidence`: stays `UNKNOWN (No buyer scoring pallet or activation block exists in runtime state.)` because runtime state holds no buyer scoring pallet.
- `Voucher evidence`, `Voucher campaign`, `Voucher pause`, `Voucher buyer issuance`, `Voucher miner issuance`, and `Voucher independence`: check single-block `Campaign`, `EmergencyPause`, `Ledger.Instruments`, `Assets`, `Holder`, and `RetainedMint.VoucherMintSkipped` evidence (`flop-testnet >= 1014042`) with buyer and miner reported separately and `Voucher independence` always `not_checked_on_chain`; any unrecorded, absent (`stored: false`), or pre-`448897` piece stays `UNKNOWN` (`null`), never `0`.
- `Reported finalized head`: the hash returned by `chain_getFinalizedHead` from that single RPC endpoint, or `UNKNOWN` if absent.
- `Ancestry to reported finalized head` (`atOrUnderFinalizedHead` in JSON): `true`, `false`, or `UNKNOWN` (`null` in JSON) using recorded block hashes and headers only. When `record-payment` captures the finalized head in the anchor run and reads that head's header by hash in a later `head-header` run from the same endpoint, `ancestryDetail` reports `at or under the finalized head, by this endpoint's answers` (naming the anchor run, header run, endpoint, and head height) while `atOrUnderFinalizedHead` is `true` only when the head is the payment block or names it as its direct parent, `false` when another head is at or below the payment block's height, so a head that is the payment block's parent gives `false`, and `UNKNOWN` otherwise; when no head header was recorded, it stays `UNKNOWN (missing recorded ancestry)`. Even when set, `atOrUnderFinalizedHead` is not finality.
- Closing evidence line: `Recorded events. A status of not seen covers only the single recorded block. Validator and audit fee events have no payer field. Missing fees and null values are unknown. Ancestry uses recorded hashes. Consensus finality was not checked.`
- Every missing or unproved field stays `UNKNOWN` with its reason in parentheses (`null` in JSON), never `0` and never treated as fine, and the entire answer reflects only what one RPC endpoint reported for that single block.

## Try a payment check

Start in the clone's `observatory` directory with Node.js 22.18 or later and npm. Run these three commands in order.

```sh
npm ci
npm run build
node dist/cli.js check-payment --recording fixtures/payment-318078 --channel 0xf7baf1ba6dbcedc32cf3a67e370c2260d295bc2a59539487811065c52f638179 --amount 0.085
```

1. npm installs the versions in the lockfile and prints its install summary.
2. The build prints the TypeScript compiler command and writes the CLI into `dist`.
3. The CLI prints JSON for block 318078 with `status: "settled"` and `reportedMinerRaw: "85000000000000000"`. The matched transfer is unknown. The recording contains no opening event identifying this channel's miner.

Only dependency installation needs a registry or a populated npm cache. The payment check reads local evidence. For the package checks used by CI, run `npm run check` here.

The upgrade watch and payment checker use the reviewed decoder in [src/scale/block.ts](src/scale/block.ts). The channel cost reader also decodes recorded events there. See [Live network status](#live-network-status) and [Recordings](#recordings) for the separate read-only network commands.

## Commands

```sh
node dist/cli.js self-check
node dist/cli.js status   --fixtures fixtures/status-healthy
node dist/cli.js escrow   --fixtures fixtures/escrows-verification
node dist/cli.js census   --fixtures fixtures/census-complete
node dist/cli.js drift    --fixtures fixtures/drift-seeded
node dist/cli.js snapshot --status fixtures/status-healthy --escrows fixtures/escrows-verification \
  --census fixtures/census-complete --drift fixtures/drift-seeded --upgrade fixtures/watch-authorized \
  --out out --log out/snapshots.jsonl
node dist/cli.js record-payment --height 456258 --channel 0xb9cf90c5cbe33c93aa50e8d97bb270efb78a38e130cfa8ff4095f572aea7f6ba --out job-456258
node dist/cli.js check-payment --recording fixtures/payment-456258-with-channel \
  --channel 0xb9cf90c5cbe33c93aa50e8d97bb270efb78a38e130cfa8ff4095f572aea7f6ba --amount 2.975
node dist/cli.js fee-level --recording fixtures/payment-456258-with-channel
node dist/cli.js miner-board --recordings fixtures/testnet-1014040-window --ours <file>
node dist/mcp-bin.js out/snapshot.json    # MCP over stdio, read-only tools
npm run build
node dist/cli.js channel-cost --network testnet --recordings fixtures/testnet-1014040-window --channel 0x08cddf16b135f98e3fd70ec35e2b377699cb44683fdefd78fb5a64885b151efa
```

For `channel-cost`, `--channel` takes a 32 byte channel id, 0x and 64 lower case hex, such as `0x08cddf16b135f98e3fd70ec35e2b377699cb44683fdefd78fb5a64885b151efa` in the recorded window example above ([Channel cost](#channel-cost)).

Except for `--help` and `-h` (which take no value and work alone as the first argument or immediately after a command name), every flag is `--name` followed by its value as the next argument. A flag the command does not
read, one given twice (escrow's `--id` excepted), `--name=value`, an empty value (an unset shell variable gives one) and an
argument that is no flag's value are refused (for `census` as a request refusal, as
`tools/recount.py` reads its own flags). Give most flags once. For `escrow`, repeat `--id` once for each distinct escrow ID: the same ID listed twice, in either case, is refused. For `census`, optional `--genesis` overrides the chain genesis pin (defaulting to the fixture's pin, then the devnet pin), and optional `--from` and `--to` set the starting and ending block heights (non-negative integers, each defaulting to the fixture's `meta.json` `census_request.from_block` and `to_block`). For `drift`, optional `--spec` selects the protocol parameter file (defaulting to the file named by `meta.json` `params_spec` relative to the fixture folder). For `snapshot`, optional `--source-sha` records a source revision label as provenance, and `--upgrade` names a folder whose `storage.json` holds the
two reads of the upgrade watch, each a call's answer as a tape keeps it, counted as read at the
status fixture's finalized head ([The upgrade watch](#the-upgrade-watch)). For the five devnet fixture commands (`status`, `escrow`, `census`, `drift`, and `snapshot`), `--now` must be an ISO 8601 time with a zone; without it a command
takes the scenario's `meta.json` `now` (for `snapshot`, the `--status` fixture's `meta.json` `now`), which must be one too. The `status` command
reads no log, so the checks against earlier snapshots run only in `snapshot`.

The snapshot log is the memory behind the rollback, changed hash and stuck height checks. Every
earlier head on the same genesis sets the finalized height floor, one that came with a read
error included, so the floor fails closed, and every earlier best height sets a floor less the lag
limit, with or without a finalized head. After a finality stall a long fork that falls away keeps
the head unusable until its best height is back within the lag limit, since a restart looks the
same. If a reading that later proves wrong keeps every later
snapshot degraded, start a new log (a new `--log` path) and keep the old one for audit: the floor
starts again from the first snapshot in the new log.

## Job reconciliation

`node scripts/reconcile-jobs.mjs --file saved.json` reads one saved `job-reconciliation/1` file and prints which jobs finished, who was paid, and what still needs checking. It is offline. It does not read a payment recording and it does not change `check-payment`. Asserted evidence does not name a payee. A payee is named only when the saved job carries finality fixture_trusted. Without that field the payee is unknown. A reconcile hold stays in place when a later refund or a later closed view arrives. Unknown stays unknown and is never 0. The result does not infer retry permission and does not grant a new paid request. It also reads a `job-reconciliation/3` file, whose receipts split a settlement into what the miner received, the two fees and the burn; [RULES.md](RULES.md) has its rules. See [docs/job-reconciliation.md](../docs/job-reconciliation.md).

## Saved payment records and retries

The two job commands say they read local files only. The verdict command and the retry command say they read the files they are given and nothing else.

The x402 job command and the Tempo job command say they open no network connection.

Within one `job-reconciliation/1` or `job-reconciliation/3` file, job ids must be unique ignoring ASCII letter case, so an exact repeat or a change of case alone refuses the whole file as a schema error, and the report keeps each accepted id as written.

`ELIGIBLE_FOR_OWNER_REVIEW` is a question for the owner and is no permission to pay.

See [Saved payment records and retries](../docs/saved-payment-records.md).

| Command | Goes in | Comes out | It never says |
| --- | --- | --- | --- |
| `node scripts/x402-jobs.mjs` | a config file and either an evidence file or a document | one JSON report, or exit 2 | that a job finished true |
| `node scripts/tempo-jobs.mjs` | a config file and either an evidence file or a document | one JSON report, or exit 2 for a refusal it catches | that a job finished true |
| `node scripts/verdict-envelopes.mjs` | one saved file, and a config file when the rail is x402 or tempo | one line per job whose verdict is `COULD_PAY_TWICE` or `UNKNOWN` | that a retry is safe |
| `node scripts/retry-decision.mjs` | one inventory and the saved line of each attempt that has one | one line whose decision is `HOLD` or `ELIGIBLE_FOR_OWNER_REVIEW` | that you may pay |

## Live network status

From `observatory/`, run `npm run build` first. The syntax below is for the live status monitor.
It defaults to devnet. Use `--network testnet` to monitor testnet. To check a testnet payment, see
[Check your own job](#check-your-own-job).

```text
node dist/live-bin.js --out <a new folder> --log <the published log folder> [--network <devnet|testnet>] [--source-sha <revision>]
```

What it does, once per run:

- Reads its log first: `--log` names a folder of day files, `<UTC date>.jsonl`, which whoever runs
  the command keeps ([Published readings](#published-readings)). A folder that does not exist is a first run. The day files are read in name order as one hash
  chained log, through the store's own reader and chain check (`src/store.ts`, `src/history.ts`).
- On devnet, reads the faucet's `/health` and `/chain` and the gateway's `/v1/models` with HTTP GET.
  Testnet has no configured HTTP endpoints, so its faucet and gateway readings remain unknown.
- Opens one WebSocket to `wss://rpc.devnet.flop.network` on devnet or `wss://testnet.flop.network` on testnet. It calls `system_chain`,
  `chain_getBlockHash(0)`, `chain_getFinalizedHead`, `chain_getHeader` for the finalized head (by
  its hash) and for the best head, `state_getRuntimeVersion` at the finalized head, and right after it
  the two reads of the upgrade watch at that same head, `state_getStorage` of `System.LastRuntimeUpgrade`
  then of `System.AuthorizedUpgrade` ([The upgrade watch](#the-upgrade-watch)). When the log
  holds a finalized head on the pinned genesis, it then calls `chain_getBlockHash` at the height of
  the latest one, the anchor, to read that block back. A first run makes no such call.
- Builds a `networkStatus` snapshot from those answers with the same code the fixtures go through,
  pinned to the selected network profile's genesis (`src/network-profile.ts`), on top of every snapshot in the log. So the checks
  against earlier snapshots run, unchanged, over real history: a finalized height below the
  highest one logged on this genesis, a changed hash at a logged height, a best height below the
  floor, a finalized height stuck past the stale limit, and a runtime version below the highest one
  logged on this genesis (a higher one is an upgrade, and changes nothing). The anchor read back
  under another hash, or gone (the node has no block at that height), is a conflict and
  `reset_detected` true: the finalized chain is not the one the log saw. An anchor read that failed
  gives no verdict: `reset_detected` is not `false` then, and the RPC detail says why.
- Writes into the folder, which must be new or empty: the snapshot (`snapshot.json`, the feeds, `upgrade.json` among them, and
  `snapshots.jsonl`, its one new line of the log, with the `seq` and `prev_hash` that follow the
  log's last line; the command never writes into the log folder itself), `tape.jsonl` (every request and its answer, in order), `run.json` (start, end,
  the revision if given, which case the log was in, how it ended) and `SHA256SUMS`.
- Prints one line with the trust, the three geneses,
  `reset_detected`, the heights, the runtime version, the runtime that executed the finalized head and
  whether an upgrade is authorised (the watch's executing state, spec name and version, and authorised
  state, each null when no watch was read), each service's health, the snapshot's `seq`
  and `prev_hash`, and the snapshot hash.
- Exits 0 when a truthful snapshot was written, even with a service down or unknown. It exits 3 for a
  reset signal (`reset_detected` true, or any conflict), 4 when the guard or the transport refused a
  request, 1 when the run broke or the log was refused, and 2 for wrong flags or a folder that is
  not empty.

`run.json` names the case the log was in, as `history.state`:

| State | What the run does |
|---|---|
| `absent` | the folder does not exist: a first run, `seq` 0 |
| `empty` | the folder holds no day file: the same as a first run |
| `read` | every line read, the chain verifies, every snapshot passes `src/snapshot-check.ts`: the new snapshot follows the last line |
| `unreadable` | a name that is no day file, a link, a day file with no line, or a line that is not what the store writes: refused |
| `broken` | a line does not follow the one before it: refused |
| `unchecked` | a line in the chain is no snapshot this code can check: refused |

A refused log is never read as no log. The run reads nothing from the network, writes no snapshot,
exits 1 and says why. It never starts a new log over a broken one. To start a new log on purpose,
move the log folder aside by hand and keep it for audit: the next run finds no log and starts at
`seq` 0. The readings published before runs kept memory are
each a log of one line, `seq` 0 with no `prev_hash`. The reader accepts such lines only at the
start of the log, before any chained line, and the chain goes on from the last of them.

Every run reads the whole log. The checks need the highest finalized and best heights ever logged
on the genesis, every hash logged at the current height, and the latest run of snapshots at that
height, which can be any length. Any bound short of the whole log would need a summary of those,
which is a second owner of the rules in `src/status.ts`. Measured on Node 22: a year of readings,
48 a day, is about 31 MB in 366 day files and takes about 1.4 s to read and check. The floors are
found by a fold over the earlier heights, so no count of them breaks the checks; a test holds them
at 200,000 earlier heads, more than eleven years at 48 a day.

A live snapshot's trust is `"trusted RPC"`. It trusts one RPC endpoint for the selected network.
On devnet it also trusts the faucet and gateway responses. It is not proof: no light client, and no header hash is checked. The anchor is one
block read from that same endpoint: it catches a chain that changed under the log (a chain restored
from a backup, or restarted from the same spec and grown past the log's heights, keeps its genesis),
not an endpoint that lies consistently.

Devnet contacts `rpc.devnet.flop.network` for RPC and uses HTTP GET on `faucet.flop.network` and
`api.flop.network`. Testnet contacts only `testnet.flop.network` for RPC. Both profiles restrict RPC
to the guard's method list, refuse redirects, hold no key, sign nothing and spend nothing.
Each request has a 15 s limit and each answer a 1 MiB limit.
Its memory is its log folder and nothing else: it keeps no cache. Its history is only as
durable as that folder: lines cut from the end of the log, a line from before memory added to,
removed from or moved within its start (those lines are each checked alone, not chained to each
other), or the whole log removed cannot be detected from the log itself. The chain catches damage
and reordering after its first chained line; it is no defence against someone who can write to the
folder, who can rebuild every hash. It reads no events, so it writes no census, no escrow state and
no drift.

### The upgrade watch

At the finalized head F the live run reads two storage values, right after `state_getRuntimeVersion(F)`
and only when it reads that, through the same guard and transport (`state_getStorage` was already on
the guard's list, which does not change). `src/upgrade-watch.ts` turns them into the snapshot's part
`upgrade` (RULES.md 7.2):

- `executing`: which runtime executed F, from `System.LastRuntimeUpgrade` read by the decoder's door
  `runtimeOfBlock`, on the chain of the genesis the status read now (never `reviewed` for a null or
  foreign genesis). `reviewed` when a `REVIEWED` line of that genesis names it, `not reviewed` when the
  record is whole but no line names it for that genesis (the name and version it states are given), `absent` when the node held
  no value, `unknown` when the call failed, the answer was no storage answer, or the bytes are no
  record.
- `authorized`: whether `System.AuthorizedUpgrade` held a value at F: `present`, `absent` or
  `unknown`. A present authorisation always carries `length` in bytes and `sha256` of the raw bytes,
  lower case hex; `bytes` is the hex as answered only when `length` is at most 256, and above that
  null, with a fixed detail. Nothing of it is decoded.
- `compared_with`, `executing_changed`, `authorization_appeared`: against the latest earlier watch in
  the log on the same RPC genesis at a lower block. An authorisation appeared when it is present now
  and was absent there, or is present with another length or another sha256; the hex is never
  compared. `at` is the status's finalized head, its hash and its height.

A failed or malformed read is `unknown`, never `absent`, and no answer's text is echoed. The watch
adds no conflict, never touches `reset_detected` and never changes an exit code; the spec floor and
`runtime_version` stay where they are. The part has its own feed, `upgrade.json`, a page section,
Runtime upgrade, and an MCP tool, `get_upgrade`. A snapshot with the part is `snapshot@1`; the lines
already in the log stay `snapshot@0`, keep their hashes and still read, and an `@0` line after `@1`
lines is read as a line with no watch, never refused.

What it can see: the live run reads when it is started by hand. The authorisation of
Nov 12 was pending for 50 seconds before the upgrade landed,
so the watch will mostly show a landed change, a new runtime against the one before it, and shows an
authorisation only when a run falls inside its window.

The real tapes in `fixtures/published-*` were recorded before runs made these reads: a test answers
them, synthetic, from the table in `test/helpers/tapes.ts` (not in this repository, so those answers cannot be
rerun here), which says why for each. The synthetic
tapes that read a runtime version hold both reads, and their `meta.json` names where each answer
comes from. `fixtures/upgrade-*` show each case: before the authorisation, the authorising block, the
first block of the new runtime (each on a log of the ones before it), a runtime no line names, both
reads failed, and answers that are no storage answer. `mutants/upgrade.json` lists historical
fault injections. Every row names a test file absent from this repository, so none of these rows
counts as current test coverage.

The command runs by hand. No check run reads the chain or publishes a reading. Its new line is in the output folder's `snapshots.jsonl`. Add that line by
hand to `<log>/<UTC date of observed_at>.jsonl` before the next run, or the next run does not build
on it. A line that does not follow the log's last line is caught at the next run, which refuses the
log as `broken` and reads nothing.

Offline, `npm test` covers it without a network: synthetic tapes in `fixtures/live-*` replayed
through the status code, the transport with a fake socket class and a fake HTTP call, a run whose
tape replays to the same snapshot. Real readings, published earlier, are in
`fixtures/published-*` (marked `synthetic: false`, with the commit they were published in, the
workflow run, the revision and the tape's sha256 in `meta.json`). Each keeps four of the files its
SHA256SUMS lists, so the reader of a published folder refuses each as kept
(`test/published-real.test.ts`); the files not kept are not in this repository. The first two are first runs:
each replays to its recorded snapshot, and the second is built on the first in one chain. The
third, `published-2026-11-11-1206`, is the first reading the memory step published, built on the
five before it, with the RPC down. Replayed on that log it asks for the anchor its tape does not
hold; with that call answered as the socket answered every other (synthetic), it gives the recorded
status but for the RPC detail, which says the anchor could not be read. The fourth,
`published-2026-11-11-1239`, is the next one, with a finalized head: replayed on its log with the
anchor answered with the hash the log holds (synthetic), it gives its recorded status but for its
trust. From its log a test builds the anchor request the next run makes, block 3473481. Synthetic second readings in
`fixtures/memory-*`, made from the first real tape, show each check against history and each
refused log. Those tapes, and the real ones, were recorded before runs read an anchor back, so they
hold no anchor call: a first run's tape replays as a first run exactly, and on a log that names an
anchor any of them is refused at the call it never answered, unless a test answers it, synthetic, as that fixture's own chain would
(`test/helpers/tapes.ts`, not in this repository, says each answer and why). Synthetic readings in `fixtures/anchor-*`, made
the same way, hold the anchor call and show each case of the anchor and the spec floor.
`mutants/live.json`, `mutants/memory.json` and `mutants/anchor.json` list fault injections and
the tests intended to catch them. Each catalog includes historical rows that name test files
absent from this repository. Those rows do not count as current test coverage.

## Recordings

```sh
npm run build
node dist/record-bin.js --requests <the request list> --out <a new folder> [--source-sha <revision>] [--rpc <a wss address on the allow list>]
```

A recording is exactly what one RPC endpoint answered to a reviewed list of read calls, for
building and testing decoders against real data. It is evidence, never proof of chain state
(RULES.md section 8).

- A request list (`recordings/requests.json` in the lab, not in this repository; see `fixtures/payment-318078/lists/anchor.json` for a small list held here) is a `flop-observatory/requests@0` in the written
  form (sorted keys, two space indent, a newline at the end), with no other key and no key twice,
  and 1 to 64 calls, each `method`, `params` (a list) and `why` (one plain line). It is reviewed
  like code, and in the lab it is the list to be recorded next.
- The seventh list (`recordings/requests.json` and `recordings/requests-inputs.json`, kept in the lab and not in this repository) covers the blocks of the devnet session batch of 2026-11-14,
  whose tapes were read through a browser pane, and the keys of eight storage maps at its last block, for the miner list. 32
  calls. It asks the finalized head, the genesis hash and the runtime version at R2's hash; then
  for each step (G1 the grant, R1 its revoke, G2 the grant over the revoked record, R2 the last
  revoke), in that order: the hash at the height of the step's parent (the block before the one
  that holds the step's transaction) and one `state_queryStorageAt` at it of nine reads in this
  fixed order: `System.LastRuntimeUpgrade`, `System.Account` of the owner and of the device,
  `FlopSessionKeys` `Sessions(owner, device)`, `SessionNonces(owner, device)`,
  `CircuitBreakers(device)`, `DelegateSessions(device)`, `SessionCount(owner)` and
  `RotationHistory(owner)`; then the hash at the step's height, the block itself, and one
  `state_queryStorageAt` of `System.Events` and the same nine. So each transaction has its state
  one block before and at its block: the owner's balance, so each fee can be held to its own fall,
  and the session's records before and after the step. At R2's hash it lists the keys of `MinerStaking.Miners`, `ModelRegistry` `Models`, `ModelsByMiner`,
  `MeasuredRoots` and `AllowedDecodePolicies`, `HwCalibration.BenchmarkBurstCaps` and
  `ComputeChannel` `MinerCapacityReservationRate` and `MinerCapacityReservations`, 1000 keys each at
  most, and last it asks the metadata at R2's hash: its sha256 against the reviewed bytes says
  whether the batch's blocks are in the reviewed encoding, and no answer proves nothing. By method:
  chain_getFinalizedHead 1, chain_getBlockHash 9, state_getRuntimeVersion 1, state_queryStorageAt
  8, chain_getBlock 4, state_getKeysPaged 8, state_getMetadata 1. 76 keys. It is the first list to
  ask `state_getKeysPaged`, which the read only guard already allowed. Every listed map's hashers
  are `Blake2_128Concat` in the reviewed metadata (one each, two for `MeasuredRoots`), so each key
  holds the parts of its map key in order, each after a 16 byte hash, and each listing's why says
  so; a test holds the hashers, so those words cannot go false unseen. A listing is whole only when
  it holds fewer keys than the count asked; one that holds exactly the count may be cut, and that is
  unknown, never guessed. The values of the listed maps come in a later list, built from this one's
  recording.
- Nothing in the seventh list was typed by hand: `test/helpers/requests/list-7.ts` (kept in the lab, not in this repository), its plan, derives
  it from `recordings/requests-inputs.json`: the owner and the device from the batch's
  `results.json` `accounts`, each step block's height and hash from `steps[i].run_time.sent`, each
  step's parent's hash from the `parentHash` of the `chain_getHeader` answer at `tape[4]` of the
  step's block tape (`tapes/<step>.block.json`; a test holds that the call there is the header of
  the step's hash), and its height as that header's number less one, the one derived number, which
  its field says in those words. The keys and the listed prefixes are built from the reviewed
  metadata of the runtime the plan names: the `System.LastRuntimeUpgrade` read at `tape[5]` of
  `tapes/R2.block.json`, at R2's hash. The same read on the block tapes of G1, R1 and G2 names the
  same spec. A file counts as an observatory tape, the other form of a runtime's source, only when
  its lines are JSON objects and its first line is the tape's schema line, the one `src/tape.ts`
  writes; any other text that is not a batch block tape is refused as a file of neither form. `test/batch-requests.test.ts` (not in this repository) held the file to that plan byte for byte, builds every
  key and prefix again with the reference decoder, holds every input to the file it names, and
  holds six keys to the key the batch's tapes asked for the same entry; no committed tape of the
  batch asked `System.Account` of the owner or of the device or `DelegateSessions(device)` (the
  pane's reads did not include them), so the owner's account key is held to the fifth list's, and
  the other two to the prefix and length of an earlier list's key for another account.
- The sixth list read the two blocks of the first recording where a compute
  channel settled, 3479299 (the gateway's channel) and 3479277 (another channel), each by the one
  `ComputeChannel.Settled` event in that block's `System.Events` on the first recording's tape, 12
  calls. It asked the finalized head and the genesis hash, then for the gateway's channel and then
  the other: the hash at the settled block's height, the block itself (`chain_getBlock` at its
  hash), so the recording holds the settle call's bytes as the block holds them, one
  `state_queryStorageAt` at it of `System.Events`, `System.LastRuntimeUpgrade` and
  `ComputeChannel.Channels` of the channel, in that order, then the hash at the parent's height and
  one `state_queryStorageAt` at the parent of `System.LastRuntimeUpgrade` and the channel's record,
  for the record before the settle. By method: chain_getFinalizedHead 1, chain_getBlockHash 5,
  chain_getBlock 2, state_queryStorageAt 4. 10 keys. The gateway's record key is the key the second
  recording asked at its call 50.
- Nothing in the sixth list is typed by hand: `test/helpers/requests/list-6.ts`, its plan, derives
  it from `recordings/requests-inputs.json`, where every channel, height and hash names a call of the
  first recording's tape: each channel the `channel_id` of the one `Settled` event of its block, each
  settled block the `chain_getBlockHash` call at its height, each parent's hash the `parentHash` of
  its child's recorded `chain_getHeader` answer, and each parent's height that header's number less
  one, the one derived number, which its field says in those words. The keys are built from the
  reviewed metadata of the runtime the plan names by a file and a field (its `RUNTIME`): the
  `System.LastRuntimeUpgrade` the first recording read at block 3479299 (seq 21), whose spec
  `runtimeOfBlock` names. A field passes as the runtime only when its tape line is an `rpc` call of
  `state_getStorage` with exactly two params: the `System.LastRuntimeUpgrade` key, built from the
  reviewed metadata of the spec the answer names, and the hash the inputs give for the plan's named
  block. The same read at 3479277 names the same spec, through the same function. In the lab, `test/settle-requests.test.ts` (not in this repository)
  held the file to that plan byte for byte, built every key again with the reference decoder, and
  held every input to the tape: the channel ids through the decoder's door; since the seventh list
  replaced it, they read the list and inputs its fixture keeps (`test/helpers/recorded-settle.ts`, not in this repository).
  In the lab, `scripts/write-requests.mjs` (`--out recordings/requests.json`, not in this repository) wrote the current list through
  its plan.
- The fifth list read the devnet test of the chain encoder, run on 2026-11-13 at spec 1014020, eight transactions
  of nine planned (T7 was not needed), 32 calls. It asks the finalized head and the genesis hash,
  then for nine blocks, the finalized block the run started from (`start.finalized` of the test's
  `results.json`) and the block of each sent step (`steps.N.run_time.sent`), the hash at its height
  and one `state_queryStorageAt` at that hash. Each of those nine batches asks the same eight keys in
  one fixed order: `System.Events`, `System.LastRuntimeUpgrade`, `System.Account` of the owner and
  of the device, `FlopSessionKeys` `Sessions(owner, device)`, `SessionNonces(owner, device)`,
  `CircuitBreakers(device)`, and `ComputeChannel` `Channels` of the channel of T3. The same eight at
  every block: the final record of the test needs the accounts, the session, its nonce and the
  breaker after every step, and the channel is read before it exists, while it is open and after it
  expired. 72 keys. After the batch of each step's block, the list asks the block itself
  (`chain_getBlock` at its hash), so the recording holds the extrinsics as the block holds them: the
  extrinsic at the index the run time record names must be byte for byte the step's signed
  extrinsic. After that, for the four steps signed with a mortal era, it asks the hash at
  the era's birth height, the hash the step's signature binds. By method: chain_getFinalizedHead 1,
  chain_getBlockHash 14, state_queryStorageAt 9, chain_getBlock 8. It is the first list to ask
  `chain_getBlock`, which the read only guard already allowed. When the list was made,
  `System.Account` was not in the decoder's reviewed shape; `decoder-shape@3` states it.
  Nothing in src changed for the list.
- Nothing in the fifth list is typed by hand: `test/helpers/requests/list-5.ts`, its plan, derives
  it from its inputs (the owner and the device from the test's `results.json`
  `accounts`, the named miner from the value `NAMED` of its `steps.json`, the channel from the
  `ComputeChannel.ForceOpenRequested` the explorer gave for that step, each block's height and hash from
  `results.json`, each birth block from `era.birth_number` and `era.birth_hash` of the step's file in
  the test's `run-2026-11-13/signed/`) and from the 1014020 metadata, found on the third recording's tape by the sha256
  its `REVIEWED` line gives. `test/encoder-requests.test.ts` (not in this repository) held the file to that plan byte for
  byte, reads it a second way from `steps.json` and `results.json`, builds every key again with the
  reference decoder, derives the channel id again from `steps.json`, and holds every input to the
  record it names; since the sixth list replaced it, they read the list and inputs its fixture keeps.
- The fifth list's recording is `fixtures/recording-20261113182100-8769e8d2841bf49a` (kept in the lab, not in this repository),
  32 of 32 answered, which keeps that list and its inputs byte for byte; the tests of the fifth list
  read those copies. `test/encoder-recording.test.ts` (not in this repository) held it to the encoder test's run time record
  (`results.json`) and its signed files (`run-2026-11-13/signed/`): every block's hash by its height,
  each step's signed extrinsic byte for byte at the index the record gives and its blake2b 256 equal
  to `extrinsic_hash`, the hash at each mortal step's birth height equal to the birth hash it was
  signed with, the sha256 and length of each step block's `System.Events` equal to what the runner
  relayed, and every block's `LastRuntimeUpgrade` naming spec 1014020.
- The sixth list's recording is `fixtures/recording-20261114071524-9afba293ba8d1b2f`,
  12 of 12 answered, which keeps that list and its inputs byte for byte. `test/settle-recording.test.ts` (not in this repository)
  holds it to itself and to the earlier recordings, for each of the two settles: the hash at the
  settled height equal to the first recording's, `System.Events` and `System.LastRuntimeUpgrade` at
  the block byte equal to the first recording's reads, the gateway's record at the block byte equal
  to the second recording's call 50, `System.LastRuntimeUpgrade` at the block and at its parent
  naming the first recording's reviewed spec, the hash at the parent's height equal to the
  `parentHash` of both recorded headers of the block, one `Settled` event of the channel through the
  decoder's door, the settle call found once in one extrinsic by the pallet and call index of the
  reviewed shape followed by the channel id, and the channel's record at the parent and at the block,
  through the door, the same but for its state (Open, then Closed). The observatory decodes no
  extrinsic: the settle call's arguments and the receipt vector are read in imd-flop
  (`test/channel-receipt-vector.test.ts` in the sibling package, not in this repository), which depends on the observatory and not the other way.
  In the lab, `scripts/fill-encoder-results.mjs` (`--out <file>`, not in this repository) filled the final record, `results.final.json` beside
  the run time record, which it never wrote, through `src/scale/block.ts`
  (`test/helpers/encoder-fill.ts` and `test/helpers/recorded-encoder.ts`, both not in this repository);
  `test/encoder-results.test.ts` (not in this repository) held the committed file to that fill byte for byte and held its
  balances, its words for a read the node holds nothing for, and its refusals: the fill gives a
  step no chain field when its block is not the one the run time record names finalized (the
  number and the hash), when the sha256 or the length of the block's `System.Events` value on the
  tape is not the `events_sha256` or `events_length` the runner relayed, when its batch answer was
  not read, its runtime is not reviewed, or it does not hold the signed extrinsic exactly once. The
  verdict of the encoder folder's `check.mjs` on it is held by that folder's own
  `final-record.test.mjs`: the observatory depends on nothing of imd-flop, which that checker
  needs, so no observatory test or script runs it.
- What the fills share (a block pinned to its runtime, by `pinOfRuntime` from its
  `LastRuntimeUpgrade` alone, so a batch with no `System.Events` is pinned the same way; the events of
  one extrinsic with its result and fee; one storage read through the door; the texts of an account,
  a session, a session nonce and a breaker read; the error rows) was `test/helpers/block-fill.ts` (not in this repository).
- The seventh list's recording is `fixtures/recording-20261114192128-f12962e17bc4c07d` (kept in the lab, not in this repository),
  32 of 32 answered, which keeps that list and its inputs byte for byte. `test/helpers/recorded-batch.ts` (not in this repository)
  read it in one place: each step's parent's hash call and batch, then the step's hash call, block
  and batch, each batch read strictly through `test/helpers/batch-answer.ts`; the eight listings;
  the metadata. `test/batch-recording.test.ts` (not in this repository) held it to the batch's committed run:
  the genesis, the runtime version and
  the metadata at R2; at each step the hash in the three places the run holds it, the parent's hash
  equal to the `parentHash` of the run's header and its height that header's number less one, the
  header whole, the one extrinsic at the run's index by its blake2b 256, the sha256 of its hex text and
  its call (every other extrinsic of the block is recorded and held to nothing: the run committed no
  block body, and no extrinsics root is computed here), `System.Events` and `System.LastRuntimeUpgrade` byte for byte to the block tape, and the
  session entries to the after tape and to P0's reads. Those last are equal bytes at two blocks, not
  one state. The finalized head of the tape's first call has no height on the tape: unknown.
- In the lab, the miner list was `listed.json`, written by
  `scripts/write-miner-list.mjs` (`--out <file>`) through `test/helpers/miner-list.ts` (both not in this repository): the keys of the
  seventh recording's eight listings, each taken apart into its map key by slicing and held by
  building it again through `storageKey`, every length from the builder, the hashers from the
  reviewed shape file with the file and the field named. A listing is refused when its count asked
  is not one the plan's own check takes (`listedCount` of `test/helpers/requests/core.ts`), it lists more
  keys than that count, its prefix is not the plan's map's or not exactly one stated entry's, a
  hasher name is no storage hasher or hides the key, a key does not start with the prefix, is listed
  twice, or does not build again (a key of two parts at exactly one split). The fixture's reader
  and the miner list each take their texts (`recordedBatchOf`, `minerListOf`), and one function
  of each reads the committed files, so every guard was held by a test with made input. `test/miner-list.test.ts` (not in this repository) held the file byte for byte, every refusal with made answers,
  the whole rule both ways, and each agreement between the listings to the sentence of the folder's
  README that states it.
- What the seventh recording added to the batch's run in the lab is `devnet-run.recorded.json`,
  beside the run folder, which it never wrote: `scripts/fill-batch-recorded.mjs` (`--out <file>`, not in this repository)
  filled it through `src/scale/block.ts` (`test/helpers/batch-fill.ts`, not in this repository, reading the fixture through
  `test/helpers/recorded-batch.ts`, not in this repository). For each step's parent and block, in the tape's order: the height
  and hash, the runtime its `LastRuntimeUpgrade` names, the owner's and the device's accounts whole,
  the session, its nonce, the breaker, the device's session list, the owner's `SessionCount` and
  `RotationHistory` decoded, and each key with the node's answer; for each step the extrinsic found
  in the block by the run's hash, its events, result and fee. What was done (the step, the
  extrinsic's hash, the nonce) comes from the run time record. A block's reads are filled only from
  a batch answer read strictly at the hash the node answered for its height, whose runtime is
  reviewed; a step's events only from events that decoded, of the one extrinsic of its block with the
  run's hash, in a body at the height asked and asked at the hash the record writes for the block (the
  body is the node's answer to a call at that hash; its header's hash is not recomputed). A step's
  extrinsic index, events, result and fee are all null otherwise. A parent block's reads are filled
  only when the step's body names the parent's hash as its `parentHash`; otherwise every read of the
  parent is unknown. A value the door decoded in another form than its field's text knows is
  unknown, in the field's own unknown word, with its reason in `reads_not_decoded`. Nothing stored is `{ "absent": true }` for an account,
  the session and `RotationHistory`, `"absent"` for the session nonce, the breaker, `SessionCount` and
  the device's list; a stored empty list is `"empty"`; null is unknown. `test/batch-results.test.ts` (not in this repository)
  held the file byte for byte, to the run time record in every field the run time record has, the owner's balance step by
  step (the free balance fell by the fee, and nothing else of the account changed but the nonce), and
  each word and refusal with made answers. Whether
  the batch folder's `check.mjs` judges the balance is unchanged: it does not.
- The fourth list read the session rerun at spec 1014020, 23 transactions in blocks 3552721 to 3553566, 48
  calls. It asks the finalized head and the genesis hash, then for each step, in the order of the
  rerun's `steps.json`, the hash at the height its `results.json` gives and one
  `state_queryStorageAt` at that hash. Each of those 23 batches asks `System.Events` and
  `System.LastRuntimeUpgrade` first, so every block names the runtime that executed it, then the
  stored values the step's `reads_after` names in `steps.json`, in one fixed order:
  `FlopSessionKeys` `Sessions(owner, device)` (active, spent, epoch_spent), `SessionNonces(owner,
  device)`, `CircuitBreakers(device)`, `ComputeChannel` `FailedAcks(named account)`,
  `FlopSessionKeys` `DelegateSessions(device)`. The device is dev1 for the steps of session A and
  dev2 for those of session B. 26 reads in all, 72 keys. By method: chain_getFinalizedHead 1,
  chain_getBlockHash 24, state_queryStorageAt 23.
- Why `state_queryStorageAt`: it is the first list to ask it. Asked one key a call, the events and
  the runtime record of 23 blocks are 46 calls and the 26 reads 26 more, over the 64 call bound
  (`MAX_CALLS`). One `state_queryStorageAt` asks all keys of one block in one call and is answered as
  one set for that block, a key that holds nothing listed with null. The guard already allowed it;
  nothing in src changed. How such an answer is read (exactly one set, the block asked, every key
  asked once and nothing else, or the read is refused) is `test/helpers/batch-answer.ts`.
- Its recording is `fixtures/recording-20261112132634-0a472f1b49f7b661` (kept in the lab, not in this repository), 48 of 48 answered, which
  keeps that list and its inputs byte for byte. `test/rerun-recording.test.ts` (not in this repository) held it to the
  rerun's `results.json`: every hash by height, the genesis, the sha256 of every `System.Events`
  value against the one computed at run time, and every block's `LastRuntimeUpgrade`
  naming spec 1014020 through `runtimeOfBlock`. In the lab, `scripts/fill-rerun-results.mjs` (`--out <file>`, not in this repository)
  filled `results.json` from it through `src/scale/block.ts` (`test/helpers/rerun-fill.ts`, not in this repository), and
  `test/rerun-results.test.ts` (not in this repository) held the committed file to that fill byte for byte and pinned the
  verdict of the rerun's `check.mjs`: all 23 steps pass. Until `decoder-shape@3` A10 was
  incomplete for its one read of `FlopSessionKeys.DelegateSessions`, an entry the shape did not
  state; `decoder-shape@3` states it, the fill ran again, and A10's read is an empty list (the node's bytes
  were 0x00). The record as the @2 fill wrote it is `fixtures/shapes-at-2/session-rerun-results.json`,
  and a test holds that nothing else changed.
- Which read covers which claim of the rerun's `plan.md`: every claim that rests on a stored value
  has the read of the step it names. probe:23 the session record and nonce at A3 (`steps.json` names no breaker read there, so the breaker part rests on the breaker read at A6 and A8); probe:28 the
  session record and `DelegateSessions` at A10; escrow:19 and escrow:28 the session record at A6;
  escrow:22 and escrow:31 the session record at A9; escrow:35 the session record and nonce at A5 and
  those and the breaker at A8; escrow:46 `FailedAcks` at A9; escrow:99 the breaker at A8; deny:41 the nonce at B9
  and B10. The reads at A2, A4, A7, B1 and B11 hold the fields `check.mjs` judges there. Every other
  claim rests on the events of its step's extrinsic, which every batch reads: the outcomes and
  errors, what moved and who paid the fee, `SessionCallExecuted`'s running totals (escrow:94), the
  ack deadline (escrow:96) and the acceptance of a `force_open` naming a non miner (escrow:44).
- Nothing in the fourth list is typed by hand: `test/helpers/requests/list-4.ts`, its plan, derives
  it from its inputs, now frozen in its recording's fixture folder, where each account, height and block hash names the file and
  field it was taken from (the rerun's `results.json`, and the deny list test's record for the
  named account), and from the 1014020 metadata, found on the third recording's tape by the sha256
  its `REVIEWED` line gives. `test/rerun-requests.test.ts` (not in this repository) held the frozen file to that plan byte for
  byte, reads its design a second way from `steps.json` and `results.json`, builds every key again
  with the reference decoder, and holds every input to the record it names. A storage value a node does not hold is
  answered as null, and that is an answer too.
- Which list is where: `recordings/requests.json` and `recordings/requests-inputs.json` (the batch record, kept in the lab and not in this repository) are the
  seventh list. When a list was replaced, its request list and its inputs were already frozen in its
  recording's fixture folder. Each `fixtures/recording-*/meta.json` keeps `recordings/requests.json` and `recordings/requests-inputs.json` as provenance of the revision it was recorded from while holding its own frozen copy beside `meta.json`. Changing `recordings/requests.json` starts a public recording only in the lab repository, which holds `.github/workflows/observatory-record.yml`; this repository holds no recording workflow. (`.github/workflows/observatory-record.yml` is not in this repository.) `test/helpers/requests/` in this repository holds `core.ts` and the five shipped plan modules `list-2.ts` to `list-6.ts` (`test/helpers/requests/list-7.ts` and
  `test/helpers/requests-list.ts` are not in this repository). The first list was not derived (it
  predates this) and stays as its fixture keeps it.
- The third list read FLOP devnet's runtime upgrade from spec 1014014 to spec 1014020
  the storage records of the devnet session tests on both sides of it, and
  the blocks of the deny list test, 63 calls. Part A
  asked the finalized head and the genesis hash, then for the four blocks around the upgrade
  (3528527, the last before it; 3528528, which carries it; 3528529, the first the new runtime
  executed; 3530299, a later finalized block of the new runtime) each hash by height, the runtime
  version at each, the metadata at 3528527 and at 3528528, and `System.LastRuntimeUpgrade` and
  `System.Events` at each. Part B read our own records at 3528527 and again at 3530299 with the same
  key. Part C read, at the blocks of steps 2, 3, 10, 11 and 12 of the deny list test, each hash by
  height, `System.LastRuntimeUpgrade` and `System.Events`, then the session of D3 at the create and
  revoke blocks and its nonce and breaker at the step that succeeded. A block is in the encoding of
  the runtime that executed it, which is what `System.LastRuntimeUpgrade` at the block names;
  `state_getRuntimeVersion` and `state_getMetadata` at a block describe the runtime of the next
  block, so at 3528528 they already answered for the new one. Its recording is
  `fixtures/recording-20261112080132-05842a6db1e9c890` (kept in the lab, not in this repository), which keeps that list and the inputs it was
  derived from byte for byte. `test/helpers/requests/list-3.ts` is its plan, and
  `test/upgrade-requests.test.ts` (not in this repository) held the frozen list to it byte for byte.
- The second list read the storage two devnet session tests left behind, 56 calls: the
  finalized head and the genesis hash, then for each of twelve blocks (ten of those tests, and two
  for one gateway channel to compare with ours) its hash by height, `System.LastRuntimeUpgrade` at
  the hash the test record gives, and the reads named there: `FlopSessionKeys` `Sessions`,
  `SessionNonces` and `CircuitBreakers`, `ComputeChannel` `Channels`, and `System.Events` where a
  call was sent, then the runtime version and the metadata at block 3498313, the last block of the
  second test. Its recording is `fixtures/recording-20261112004113-0b2b505d2d4b703b` (kept in the lab, not in this repository), which keeps
  that list (`requests.json`) and the inputs it was derived from (`requests-inputs.json`) byte for
  byte. `test/helpers/requests/list-2.ts` is its plan, and `test/storage-requests.test.ts` (not in this repository) held the
  frozen list to it byte for byte, with every key built again and every input held to its record.
- The first list asked the finalized head and the genesis hash, then for each of twelve blocks
  with compute channel events its hash by height, its header, `System.Events` and
  `System.LastRuntimeUpgrade` at its hash, then the runtime version and the metadata at the last.
  Its recording's fixture keeps it, byte for byte, as
  `fixtures/recording-20261111160917-3c228907aa129a01/requests.json`, and the tests that read that
  recording read that copy.
- A list that is not in that form, or that holds a method the read only guard refuses, is refused
  before anything is sent: nothing is read from the network, and the run says why.
- Each call is made once, in order, one at a time, on one socket, through the same transport and
  guard as the live run (`src/net-root.ts`, `src/net.ts`), and recorded on a tape by the same code. The next call is
  asked only once the one before has its answer, which `test/record-run.test.ts` (not in this repository) held with a fake
  transport that counts the calls in flight: four `state_getMetadata` calls sent at once over one
  socket failed with a socket error where one at a time answered. A call that
  failed on the way (an RPC error, its time limit, an answer over its limit, a socket that failed)
  is recorded as its error, and the run goes on. An RPC error is recorded as `rpc error <code>:
  <message>`, then ` (data: <its JSON>)` when the node's error holds a data field, whatever its
  value, since a node may give its reason there and not in the message (`rpcErrorWords` in
  `src/net.ts`).
- Each call has the 15 s limit, but `state_getMetadata`'s, which has 60 s (`RECORD_TIME_LIMITS`).
  A caller may state from 1 ms to 120 s for a method. The live run states no
  longer limit, so its limit is unchanged.
- Each answer has the 1 MiB limit, but `state_getMetadata`'s, which has 8 MiB (about 964 KB as hex
  for spec 1014014 and 974 KB for spec 1014020). The live run states no larger limit, so its limit is unchanged.
- The address: the record command calls `DEVNET_RPC_URL`, as it always did, unless
  `--rpc` names another. `--rpc` takes only a wss address whose host the transport's allow list holds
  (`offRpcList` in `src/rpc-address.ts`, which reads `ALLOWED_HOSTS`, the one list, and adds none), with no
  port, user or password, at the path `/` alone, with no query and no fragment, not even an empty
  `?` or `#`, and then only when it is exactly one of `RPC_URLS`, `wss://` and a wss host of the list, by string equality: no
  other spelling of a listed host, not its case, a space, a tab, a percent escape, `:443`, an empty
  user, backslashes, dot segments nor its last slash. Two wss hosts are there, devnet's and
  testnet's, so `--rpc` can name only `wss://rpc.devnet.flop.network`, `DEVNET_RPC_URL`
  itself, or `wss://testnet.flop.network`, never with the last slash the FLOP pages write. Any other address, an https
  host of the list among them, is refused as wrong flags where the flags are read: exit 2, before
  any folder or transport is made, so no socket is made and nothing is sent. The transport holds its
  address to the same rule when it is built, and refuses and records any other. A host joins the
  list only by a reviewed change of `ALLOWED_HOSTS` in `src/rpc-address.ts` (re-exported by `src/net.ts`), never from a file, an argument or the environment
  alone. `run.json`'s endpoint is `rpc ` and the address called, as it was given. The live command
  reads no `--rpc`: it selects its listed RPC endpoint from `--network <devnet|testnet>` (defaulting to `devnet`, or calling `wss://testnet.flop.network` for `testnet`).
- It writes `tape.jsonl`, `run.json` (start, end, the revision if given, the endpoint, the sha256 of
  the request list as read, how many calls were asked, answered and failed, how it ended) and
  `SHA256SUMS` into a new folder, prints one notice line with the counts and the byte length and
  sha256 of each metadata answer's decoded bytes, and exits 0 when every call was made and
  recorded (answered or failed), 4 when the guard refused a request, 1 when the list could not be
  read or was refused or the run broke, and 2 for wrong flags or an output path that is not a new
  or empty folder (a file, a path under a file, a folder that is not empty or cannot be made, a
  folder above it that does not exist, or a symlink at the path or at its last parent, never
  followed), with the transport closed and nothing sent. It makes only the output folder itself,
  never a chain of folders, so make the folders above it first. A metadata answer's hex is read
  as the decoder reads it, 0x and lower case.

`judgeRecording` in `src/recording.ts` reads a recording, each file's text once, so what is summed is
what is parsed: exactly its three files, each matching
`SHA256SUMS`, `run.json` a `flop-observatory/record-run@0` in the written form, from the endpoint
`rpc ` and a wss address the allow list takes, that exited 0 and names the list's hash, and a tape
that holds exactly the calls of that list, in order, each
answered or failed, each tape line in its own canonical form (a line spelled another way, an
integer above 2^53 included, is refused). It gives the calls with their answers, and the tape
replays through `TapeTransport`.

No workflow runs it. The recorder runs by hand. A recording is named by its `<id>`: the UTC time
the run started as 14 digits, a dash and the first 16 hex of the request list's sha256.

So a push no longer starts a recording or publishes a reading: no workflow has a push path now. A
recording is copied into `fixtures/` by hand, with its provenance and the request list it was made
from, when a decoder needs it.

Offline, `npm test` covers the request list's form, each list against what it was made from, the
run over a fake socket that answers each call
(answers, RPC errors, a time limit, a metadata answer after 15 s and before its 60 s, answers over
and under their limits, a socket refused), `--rpc` taken and refused and the address handed to
the transport, and the reader on doctored copies, its endpoint among them.

## Decoder

`src/scale/` and `src/hash/` turn the bytes of a recording into values: the runtime metadata, any
value by its type, storage keys, the events of a block, and the value of a storage entry at a
block. Every command that decodes chain data enters through `src/scale/block.ts`: the upgrade watch reads `System.LastRuntimeUpgrade` through `runtimeOfBlock` in
the live run and in the snapshot command's `--upgrade` ([The upgrade watch](#the-upgrade-watch)), and
`check-payment`, `record-payment`, `channel-cost`, `miner-board` and `fee-level` decode recorded blocks, events, storage values, constants, storage keys and channel escrow accounts through the same module. They parse bytes that came from the network, so every input is treated as hostile. They
are pure: no file, network, clock or random access, which the source scan holds them to.

| Module | What |
|---|---|
| `src/scale/reader.ts` | SCALE bytes with a position: compact integers in their shortest form only, fixed width integers to 256 bits, bools, strict UTF-8, and lengths that must fit in the bytes left. Every refusal is a `ScaleError` |
| `src/hash/xxhash64.ts`, `src/hash/blake2b.ts` | xxHash64 and BLAKE2b, written from their specifications, with no dependency |
| `src/scale/metadata.ts` | a strict parser of metadata version 14, read whole to its last byte; any other version is refused |
| `src/scale/decode.ts` | any type of a parsed metadata into a JSON safe value: integers past u32 as decimal strings, bytes as hex, variants as `{ variant, fields }` |
| `src/scale/storage-key.ts` | a storage key from a pallet, an entry and its map keys, with the hashers the metadata states |
| `src/scale/events.ts` | System.Events by the type the metadata gives it: each event with its pallet name and index, its name and variant index, its fields and its phase |
| `src/scale/shape.ts`, `shapes/` | the shape pin: the reviewed shapes, the shape with its table of types, and the one function that refuses any other |
| `src/scale/block.ts` | the one entry module outside `src/scale/` for decoding chain data once the block's shape is pinned, exporting eight functions (`hasExactExtrinsicLength`, `runtimeOfBlock`, `decodeBlockEvents`, `decodeStorageValue`, `storageKeyOf`, `decodeConstantValue`, `escrowAccountOf` and `reviewedGenesisOf`) plus three runtime-scope predicates (`isStatedEntryFor`, `isStatedConstantFor` and `statesTestnetVoucher`) |

What this package exports to another package (`package.json` `exports`, held by
`test/package-exports.test.ts`): exactly four entries: `flop-observatory/channel-cost`, `flop-observatory/recording`, `flop-observatory/scale/block` and `flop-observatory/shapes/*.json`. `flop-observatory/scale/block` is the decoder door,
`src/scale/block.ts` as built to `dist/scale/` with its declarations (`tsconfig.json` emits them).
`flop-observatory/shapes/*.json` are the reviewed shape files. Nothing else of the package can be
imported by name. imd-flop reaches the decoder this way (`file:../observatory`, its
`src/chain-read/door.ts`), so the observatory is built before imd-flop wherever imd-flop is built
or tested. Every pin input the door takes carries the chain's genesis hash, so a
caller reads `chain_getBlockHash [0]` on the connection it reads the block on and hands it in.

What a decoded value proves: nothing about the chain on its own. A recording is what one RPC
endpoint answered (RULES.md section 8), and a decoded value is that answer read. It is evidence,
not proof. A value does not say its own type either: a reader goes by the type's kind in the
metadata, never by the form of the value.

The shape pin. `REVIEWED` in `src/scale/shape.ts` lists each reviewed shape: a spec name and
version, the genesis hash of the chain it was reviewed for, the sha256 and length of the metadata
bytes at that spec, and the sha256 of the shape file. The first is `tzkv-runtime` 1014014, metadata `f4fd2add...3444` of 482132 bytes, and
`shapes/tzkv-runtime-1014014.json` (sha256 `f9dd5460...c513`, `flop-observatory/decoder-shape@5`). A test derives
the file a second way, from the reference decoder's own parse. The shape file is derived from that metadata. One frozen table,
`STATED_TABLE` in `src/scale/shape.ts`, names the stated pallets and their entries, and the file
has one section for each pallet (its name in snake case) with the pallet's index, its storage
prefix and one part for each stated entry (the entry's name in snake case). The base table `STATED_TABLE` holds 25 stated entries:
System Events, LastRuntimeUpgrade and Account; ComputeChannel Channels, FailedAcks,
ChannelAuthoredOpenedAt, MinerCapacityReservationRate, MinerCapacityReservations,
ChannelCalibrationSnapshots and ChannelDecodePolicies; FlopSessionKeys Sessions, SessionNonces,
CircuitBreakers, DelegateSessions, SessionCount and RotationHistory; ModelRegistry Models,
MeasuredRoots, AllowedDecodePolicies and ModelsByMiner; MinerStaking Miners; HwCalibration
CalibrationVersions, LastInitialCalibration and BenchmarkBurstCaps; Aleph LastFinalized. A second frozen table beside
it, `STATED_CONSTANT_TABLE`, names the stated constants of a pallet, each with its name in the
metadata and its key in snake case: ComputeChannel UnconsentedReservationTariff, BasePerTurn,
MaxSettlementTurns, MaxUnconsentedSessionBlocks, AckWindow and MaxCapacityReservationsPerMiner;
FlopSessionKeys CircuitBreakerPeriod, CircuitBreakerMaxTxs, CircuitBreakerMaxSpend and
MaxSessionDuration; HwCalibration CalibrationLeaseBlocks. Each pallet of it is a pallet of
`STATED_TABLE` under the same section (`checkConstantTable`, which `checkTables` runs when the
module loads). Its
constants go into one part of their pallet's section, named `constants`, beside the section's
entries: one key for each constant, holding its type's name and its value bytes as hex, as the
metadata holds them, and each such type is a root of the type table. A section of a pallet with no
stated constant has no `constants` part. `System.Version` is not in that table and is stated as
before. A stated entry or constant a runtime's metadata does not hold is written in one fixed form,
`{ "absent": true }` (`ABSENT`), which says it is absent and nothing else and adds no type: at
1014014 the entries MinerCapacityReservationRate and MinerCapacityReservations and the constants
UnconsentedReservationTariff, MaxUnconsentedSessionBlocks and MaxCapacityReservationsPerMiner, which
the upgrade to 1014020 added. No line of base `STATED_TABLE` or `STATED_CONSTANT_TABLE` names a spec version; beside them, frozen `SCOPED_TABLES` defines four runtime-scoped rules merged in order by `tablesFor(specName, specVersion)` under the same `flop-observatory/decoder-shape@5` schema (`devnet-1014038-market-state` adding `ModelRegistry.MarketStates` for `tzkv-runtime` `1014038` for `26` entries total, plus `testnet-1014042-fee-multiplier` adding `TransactionPayment.NextFeeMultiplier`, `testnet-1014042-existential-deposit` adding `Balances.ExistentialDeposit`, and `testnet-1014042-voucher` adding 13 voucher, asset, hold, ledger, campaign, bootstrap, mint, timestamp and pause entries and `Ledger.MaxInstruments` for `flop-testnet >= 1014042`, giving `39` stated storage entries and `13` stated constants on `flop-testnet` `1014042`, `1014047` and `1014049`). A stated pallet a
runtime does not hold refuses the whole shape, and so does a stated pallet with no storage part: the
absent form is for an entry or a constant, never for a pallet's whole storage. Beside them the file states
the System.Version type, the ComputeChannel events with each field's name and type, the fields of
an event record, of LastRuntimeUpgrade and of a channel, a channel's states, and a table of the 488
types (491 at 1014020) reachable from the stated entries' keys and values, the stated constants'
types and the Version type, each with its kind,
path and what the kind holds. Each entry is stated with its modifier, hashers, key type, value type
and the default bytes the metadata gives it, and each pallet with the storage prefix every key of
it starts from, so a changed prefix changes the file. `STATED_ENTRIES` lists the 25 base entries and is
derived from `STATED_TABLE`, while `STATED_CONSTANTS` lists the 11
base constants from `STATED_CONSTANT_TABLE`; `isStatedEntryFor` and `isStatedConstantFor` combine those base lists with the matching `SCOPED_TABLES` rules for `(specName, specVersion)`. Version 3 added
System.Account, FailedAcks, ChannelAuthoredOpenedAt, DelegateSessions and the three pallets
ModelRegistry, MinerStaking and HwCalibration with theirs; every part version 2 held is where it
was. Version 4 added the eight entries ModelsByMiner, BenchmarkBurstCaps,
MinerCapacityReservationRate, MinerCapacityReservations, ChannelCalibrationSnapshots,
ChannelDecodePolicies, SessionCount and RotationHistory, the constants, and the absent form; every
part version 3 held is where it was. Version 5 added the pallet Aleph with its one entry LastFinalized,
the chain's own last finalized head as a pair of a u32 height and an H256 hash, which imd-flop's reclaim
reads; every part version 4 held is where it was. To add a base entry across all runtimes: one line in `STATED_TABLE` after its pallet's
lines, every shape file written again, every `shapeSha256` value of `REVIEWED`, the hand list of
`test/helpers/reference-shape.ts`, and the entry list of `scripts/shape-diff.mjs` (a new pallet
also needs its section in the diff); to add a runtime-scoped entry without rewriting earlier runtimes' shape files, add or extend a rule in `SCOPED_TABLES` under `decoder-shape@5` and update the matching shape files, `REVIEWED` digests, `test/helpers/reference-shape.ts` and `scripts/shape-diff.mjs`. An entry's key is never a part name of its section:
`SECTION_PARTS` in `src/scale/shape.ts` is the one list of the parts a section holds beside its
entries (`index`, `storage_prefix` and `constants` in every section, `version` in the system
section, `events` and `channel_states` in the compute channel section), `deriveShape` sets each
part only through `setPart`, which refuses a name not on its section's list, and `checkTables`,
run when the module loads on both the base tables and every merged `SCOPED_TABLES` rule, refuses an entry keyed by one of them, naming the pallet, the entry and
the key. A part set inside an entry, such as the event record's fields under the system section's
`events` entry, is not a part of the section. To add a constant: one line in `STATED_CONSTANT_TABLE` across all shapes (a new shape version, reviewed as one) or a runtime-scoped constant in `SCOPED_TABLES` under `decoder-shape@5`, updating the same files. The value of a stated constant is read
only through `decodeConstantValue` in `src/scale/block.ts`: the same pin a stored value's read
passes, then the constant in the pinned metadata decoded by its type with the decoder the stored
values use. A name the shape does not state is refused before any other field is read. A read of
an absent entry or constant, by either door, is refused in words that name the spec and the thing
(`spec "tzkv-runtime" 1014014 has no storage entry ComputeChannel.MinerCapacityReservations: the
reviewed shape states it absent, so it has no value at this runtime, not even a default`; the spec
name is JSON in every refusal that prints one, lineFor's refusal of another chain too); it is
never an answer of nothing stored. A record filled through the door keeps the shape name of
its day: `test/helpers/shape-of-its-day.ts` (not in this repository) was the one place each filled record's shape name was
stated in the lab, and the fills took it from there, so a new shape version wrote no committed record again. The
miner list was a record of its day too:
its writer took its shape name from there, `decoder-shape@4`, while reading the hashers from the
reviewed file of today. In the lab, a shape file was written by `scripts/write-shape.mjs` (not in this repository):
`scripts/write-shape.mjs` (`--spec <version> [--spec-name <name>] [--genesis <0x hash>]`, not in this repository) found the reviewed line by
the one lookup, `lineFor`, by spec name, spec version and genesis: `--genesis` is required
whenever two reviewed lines have the version, `--spec-name` whenever the lines of the version hold
more than one spec name, a flag that names no line is refused in `lineFor`'s words, and when one line
has the version a flag may be left out and the first line of the output says which line was taken.
It derives the line's file from the metadata found
by the line's sha256 on the tape that holds it (the third recording's, for 1014027 and 1014029
the recording of 2026-11-19, for 1014031 call 00 of the set of
2026-11-20, for `flop-testnet` 1014035 `p3-testnet/try-1` of the testnet
recording of 2026-11-24, or for 1014038 the try `metadata` of the runtime
move's recordings of 2026-11-26, or for `flop-testnet` 1014039 call 64 of the
recorded boundary `fixtures/testnet-1014039-boundary-try-1/`, or for `flop-testnet` 1014040 the run
`meta-304224` of the recorded window `fixtures/testnet-1014040-window/`), read through `test/helpers/recorded-facts.ts` (not in this repository), and reported whether the committed file matched, exit 0 or
1, or with `--write` wrote it. It refused with exit 2 and one line a `--spec` with a leading zero and a tape that did not hold the metadata. In the lab, `scripts/cli-checks.mjs` (not in this repository) ran that compare across the earlier nine lines; `REVIEWED` in this repository now holds fourteen reviewed lines (`14` shape files in `shapes/*.json` and `13` diff files in `shapes/diff-*.txt`). A file
of another format (the two `decoder-shape@2` files are kept in `fixtures/shapes-at-2`) is refused
by the pin, the diff and the writer's compare, each naming both formats. `pinShape` refuses, and says why, when the spec is not reviewed, the
chain's genesis is not the one its line was reviewed for, the metadata bytes or the shape file are
not the reviewed ones, the shape derived again differs from the file, or the block's
LastRuntimeUpgrade names another spec.

The genesis. Each line names the genesis hash of its chain, the answer to
`chain_getBlockHash [0]` on the recording that holds its metadata (the six lines of devnet:
`0x99c172c0...d631`, at seq 1 of the third recording for 1014014 and 1014020, at seq 1 of the
recording of 2026-11-19 for 1014027 and 1014029, at call 02 of the set of 2026-11-20 for
1014031, and in the genesis try of the runtime move's recordings of 2026-11-26 for 1014038, equal to `DEVNET_GENESIS` of `src/status.ts`; the line of testnet, flop-testnet 1014035:
`0x918abd58...d800`, at p1 of the testnet recording of 2026-11-24; the second line of testnet, flop-testnet 1014039:
`0x918abd58...d800`, at call 01 of the recorded boundary `fixtures/testnet-1014039-boundary-try-1/`; the third line of testnet, flop-testnet 1014040:
`0x918abd58...d800`, at anchor 0 of the recorded window `fixtures/testnet-1014040-window/`; and the fourth, fifth, sixth, seventh and eighth lines of testnet, flop-testnet 1014042, 1014047, 1014049, 1014057 and 1014058, all on `0x918abd58...d800`, making fourteen reviewed lines in all, six of devnet and eight of testnet; `test/genesis-pin.test.ts`, not in this repository, held the earlier lines, while `test/runtime-testnet-1014042-reader.test.ts`, `test/runtime-testnet-1014047-reader.test.ts` and `test/runtime-testnet-1014049-review.test.ts` hold three of the later lines and `test/runtime-testnet-1014058-pin.test.ts` the newest). Every pin input carries `genesisHash`, the
chain's block 0 hash as the node the block was read from answered it, and `pinShape` together with the five pin-input doors in `src/scale/block.ts` (`decodeBlockEvents`, `decodeStorageValue`, `storageKeyOf`, `decodeConstantValue` and `escrowAccountOf`)
refuse any other, right after the spec is found and before any byte is hashed or
parsed: a reset devnet or a testnet running the same runtime answers the same spec, metadata and
LastRuntimeUpgrade, and only block 0 tells them apart. A node that lies can lie about block 0 too,
so this guards against a wrong network, not a lying one. A line holds the facts of the pin it is
handed, the genesis and the runtime record, and never the chain the bytes came from. The caller must
take the genesis and the record from the same node and the same read as the bytes. The fills of the committed records take
each recording's own genesis answer, so a record is never filled from a recording whose genesis
was not read. `runtimeOfBlock` takes the genesis too: it names a line only for the chain that
line was reviewed for, by the pin's own check 6, and the pin checks it again. It reads each part of its input
once and copies the bytes, so what is hashed is what is parsed. The first recording pins and
decodes exactly as it did under `decoder-shape@1`. The shape file's own sha256 is what
holds the deriving code to the review: a changed `deriveShape` with a file written again from it
passes every other check. A new runtime spec is decoded only after its shape file and its line are
added to `REVIEWED`. Outside `src/scale/`, only `block.ts` may be imported from it.

Two reviewed runtimes. The second line of `REVIEWED` is `tzkv-runtime` 1014020, metadata
`91294eb6...8238` of 487100 bytes, and `shapes/tzkv-runtime-1014020.json` (sha256 `59ff2f5a...a0f2`,
491 types), derived by the same `deriveShape` from the metadata the third recording holds at block
3528528 and a second way from the reference's parse (`test/upgrade-shape.test.ts`, not in this repository). What differs
from 1014014 is `shapes/diff-tzkv-runtime-1014014-1014020.txt`, written by `scripts/shape-diff.mjs`,
which compares types by structure and never by id: ComputeChannel adds the events
CapacityReservationRateSet and CapacityReservationDropped, Aleph adds CommitteeSeedFallback to the
outer event enum, ComputeChannel's entries MinerCapacityReservationRate and
MinerCapacityReservations and its constants UnconsentedReservationTariff,
MaxUnconsentedSessionBlocks and MaxCapacityReservationsPerMiner are absent before and stated after,
and FlopSessionKeys, ModelRegistry, MinerStaking and HwCalibration have no difference, nor have the parts of Aleph the shape
states (its index, its storage prefix and LastFinalized). Every stated entry's prefix, hashers, key,
modifier and default bytes are unchanged, and so is the value type of every stated entry but
System.Events, whose value is the outer event enum, which gained those three event variants. The
diff's first line names both specs; it refuses, in one line on stderr and with exit code 2, a file
that cannot be read, is not JSON, is not `decoder-shape@5`, or lacks or adds a part it reads. Exit
code 0 means it compared, a difference found or not: a test holds the committed diff to a fresh run,
and that test is the check.

Four reviewed runtimes. The third and fourth lines of `REVIEWED` are `tzkv-runtime`
1014027, metadata `ee0947fd...1253` of 494186 bytes, and `shapes/tzkv-runtime-1014027.json` (sha256
`c3dd4cb7...2960`, 492 types), and `tzkv-runtime` 1014029, metadata `9de970ed...d13b` of 494395 bytes, and
`shapes/tzkv-runtime-1014029.json` (sha256 `11203cea...e587`, 492 types). Both are derived by the same
`deriveShape`, which needed no change, from the metadata on the tape of the recording of 2026-11-19
(one node's answers, 16 of 34 calls answered), and a second way from the reference's parse
(`test/runtime-1014029.test.ts`, not in this repository). The 1014027 metadata is the recorded bytes, checked by sha256.
What differs from 1014020 is `shapes/diff-tzkv-runtime-1014020-1014027.txt`:
ComputeChannel adds the events ChannelFeeProfilePinned (index 62) and ValidatorFeeAccrued (index
63), both also in the outer event enum, which gains new variants of DaRegistry, HasStation and
Validators too; no stated entry, constant, channel field, state or pallet index changed. What differs
from 1014027 to 1014029 is `shapes/diff-tzkv-runtime-1014027-1014029.txt`: nothing the shapes
state, and the two files differ in their spec version alone. No block of either runtime is decoded
yet: the recording holds none.

Five reviewed runtimes. The fifth line of `REVIEWED` is `tzkv-runtime` 1014031, metadata
`5b697251...b390` of 511921 bytes, and `shapes/tzkv-runtime-1014031.json` (sha256 `de2e8b64...80ba`,
517 types), derived by the same `deriveShape`, which needed no change, from call 00 of a set of one
call recordings of 2026-11-20
(one node's answers, six calls each answered on its first try, two not run), and a second way
from the reference's parse (`test/runtime-1014031.test.ts`, not in this repository). The metadata is the recorded bytes,
checked by sha256. In the lab, the set was read by `test/helpers/recorded-facts.ts` (not in this repository): it judged each
call's list and tries, and gave every recording's genesis, metadata, version and
LastRuntimeUpgrade by what was asked, never by a seq; the helpers of the other recordings asked it too,
and each read its recording byte for byte as before (`test/recorded-facts.test.ts`, not in this repository). What differs
from 1014029 is `shapes/diff-tzkv-runtime-1014029-1014031.txt`: nothing the shapes state of
Aleph, ComputeChannel, FlopSessionKeys, ModelRegistry, MinerStaking and HwCalibration; the outer event enum
gains six variants, Assets, Holder, Ledger, Campaign, RetainedBootstrap and RetainedIssuer, each a
pallet the 1014029 metadata does not hold, at its index in the 1014031 metadata (150 to 155). That
is why the type table grows from 492 to 517: the new pallets' event types are reachable from
System.Events. No block of 1014031 is decoded yet: the set holds none.

Six reviewed runtimes at that step, the first of testnet. The sixth line of `REVIEWED` is `flop-testnet`
1014035, testnet's runtime, on testnet's genesis `0x918abd58...d800`, the first of the six lines reviewed for testnet's genesis rather than
devnet's: metadata `6f6edec0...d1c0` of 480345 bytes, and `shapes/flop-testnet-1014035.json` (sha256
`99c388da...7578`, 464 types), derived by the same `deriveShape`, which needed no change, from the
one answer of `p3-testnet/try-1` in the testnet recording of 2026-11-24
(two tries, one node's answers, each call answered), and a second way from
the reference's parse (`test/runtime-1014035.test.ts`, not in this repository). Its genesis is the answer of
`p1-testnet/try-1` to `chain_getBlockHash [0]`, and its spec the metadata's own `System.Version`.
The one reader judges each try on its own files (`judgeTries` in `test/helpers/answered-facts.ts`, which reads no file),
and refuses tries whose `run.json` endpoints differ, so the facts it merges were all asked of one
endpoint. A devnet head is refused by this line, and a testnet head by each line of devnet, by the pin's check
6, in words that name the genesis that did not match (`test/genesis-pin.test.ts`, not in this repository). What differs
from 1014031 is `shapes/diff-tzkv-runtime-1014031-flop-testnet-1014035.txt`: nothing the shapes
state of Aleph, ComputeChannel, FlopSessionKeys, HwCalibration, MinerStaking and ModelRegistry;
the outer event enum loses seven variants, Assets, Holder, Ledger, Campaign, RetainedBootstrap,
RetainedIssuer and PaidStorage, each a pallet the 1014035 metadata does not hold; FlopPoui's
SimulatorModeChanged (index 1) is gone and each event after it sits one lower; and Balances' Held
loses the hold reason PaidStorage. The diff compares what the stated entries and constants hold, and
not the types reached only through a param (each pallet's Call and the RuntimeCall are), so a change
of a call does not show in it; the differ that follows params is a later batch. The type table holds
464 types (517 at 1014031). ComputeChannel's
error enum gains ChannelPriceMissing and ZeroChannelPrice at 142 and 143, which the shape does not
state: a test names a Module error at either by 1014035's own error enum and finds it unknown at
1014031 (`test/runtime-1014035-events.test.ts`, not in this repository). It names an error only when bytes 1 to 3 of its
four bytes are zero; else it gives no name, and the door's event shows the bytes as they are.
No recorded `1014035` block, event, extrinsic or
storage value is decoded from that recording: it reads no `System.LastRuntimeUpgrade`, so its historical tests pinned the
line with a record they made of its spec name and version and decoded only events they made (later testnet fixtures in `fixtures/testnet-1014039-boundary-try-1/`, `fixtures/testnet-1014040-window/`, `fixtures/payment-*-with-channel/`, `fixtures/testnet-1014047-candidate/`, `fixtures/testnet-1014049-candidate/` and `fixtures/testnet-1014049-note/` decode recorded testnet blocks, events and storage values).

Seven reviewed runtimes, the runtime move. The seventh line of `REVIEWED` is `tzkv-runtime`
1014038 on devnet's genesis, after testnet's line, so testnet's is still the sixth: metadata
`733a98dd...e07b` of 515365 bytes, and `shapes/tzkv-runtime-1014038.json` (sha256
`40d339fa...a28c`, 520 types), derived by `deriveShape` from the
one answer of the try `metadata` in the five recordings of 2026-11-26
(one or two calls each, one node's answers, each call answered), and a second way from the reference's parse
(`test/runtime-1014038-move.test.ts`, not in this repository). The try `metadata` was asked at the finalized head the try
`head` answered, and so was the try `pinned`, whose `System.LastRuntimeUpgrade` names the line.
Its genesis is the answer of the try `genesis` to `chain_getBlockHash [0]`. The one reader judges
the five tries on their own files (`recordedMove`, through `judgeTries`). The line and the file are
based on the recorded candidate, extended here to state ModelRegistry.MarketStates.
The diff is `shapes/diff-tzkv-runtime-1014031-1014038.txt`. Five pallets have no stated change
(Aleph, ComputeChannel, FlopSessionKeys, HwCalibration and MinerStaking). The outer event enum
gains CalibrationOracles at 110, and Proxy's PureCreated names a ProxyType that gains
SudoOperational at 5. These took the candidate from 517 types to 519. The MarketStates value
adds the 520th type. Read 5 reads the optional value at the pinned finalized head. It carries
the model hash and the u128 `epoch_price_per_gflop`. The upgrade recording supplies its type.
The new ComputeChannel storage entries and errors named in the recording's `compare.txt` (not in
this repository) remain outside the shape. No block of 1014038 is decoded yet. The recordings hold
none, and the block where 1014038 began is unknown.

Eight reviewed runtimes, two of testnet. The eighth line of `REVIEWED` is `flop-testnet`
1014039 on testnet's genesis `0x918abd58...d800`: metadata `2924379f...5a89` of 482985 bytes, and
`shapes/flop-testnet-1014039.json` (sha256 `d4f5d657...154d`, 466 types), derived by `deriveShape`,
which needed no change, from call 64 of the recorded boundary
`fixtures/testnet-1014039-boundary-try-1/` (64 one call runs of the observatory's recorder, each its
own list, run and folder, and the index `boundary.json`), and a second way from the reference's
parse (`test/runtime-testnet-1014039.test.ts`, not in this repository). `recordedBoundary` judges each run with its own
request list. Block 144104 carries the upgrade and still executed testnet's 1014038, by its own
`System.LastRuntimeUpgrade`, though the version answered at it names 1014039, the next block's.
Block 144105 is the first block 1014039 executed, and 144106 the second: each is selected by its own
LastRuntimeUpgrade on testnet's genesis, pinned with the metadata answered at 144104, and its six
events read to their last byte, as the reference decoder reads them. With the line left out both
are refused. The carrier is refused by the new line, with its executing metadata and with the
metadata answered at it. Testnet 1014036, 1014037 and 1014038 are refused by name and version, and
each chain's record on the other's genesis. No body of any block is read: a body claimed for a block
is refused unless its header hashes to that block. The diff from testnet's 1014038, derived from the
metadata at 144103, is `shapes/diff-flop-testnet-1014038-1014039.txt`: nothing the shapes state. The
shape states no market price: ModelRegistry.MarketStates stays devnet 1014038's alone. A stable
witness, five runs at block 295416 copied byte for byte into `fixtures/testnet-1014039-run1/`
(`test/runtime-testnet-1014039-run1.test.ts`, not in this repository), gives the same metadata at that block and at its
parent, a header that hashes to the hash asked, the hash asked at its own height, and a
LastRuntimeUpgrade that names the line; it is pinned with its parent's metadata. RULES.md section 10
names this line as its recorded boundary exception.

Nine reviewed runtimes at that step, three of testnet (twelve reviewed runtimes in all once lines ten through twelve, `flop-testnet` `1014042`, `1014047` and `1014049` below, are included: six of devnet and six of testnet). The ninth line of `REVIEWED` is `flop-testnet`
1014040 on testnet's genesis `0x918abd58...d800`: metadata `0014d425...d9d4` of 483008 bytes, and
`shapes/flop-testnet-1014040.json` (sha256 `40bd7ea5...b36e`, 466 types), derived by `deriveShape`,
which needed no change, from the run `meta-304224` of the recorded window
`fixtures/testnet-1014040-window/` (51 runs of the observatory's recorder, each its own list, run and
folder), and a second way from the reference's
parse (`test/runtime-testnet-1014040.test.ts`, not in this repository). It is a line of its own because the runtime adds the
proxy permission ValidatorActivation at index 6, and an event of System.Events can carry that byte,
which the 1014039 metadata refuses: the diff from testnet's 1014039,
`shapes/diff-flop-testnet-1014039-1014040.txt`, names that one change, reached through
Proxy.PureCreated. `recordedWindow` judges each run with its own request list and joins them: the
genesis, the finalized head at 304823 and its header, the canonical hash at every height from 304223,
and each block from 304224 to 304823 read once, its header hashed to that hash and linked to the
block before, its events, its own LastRuntimeUpgrade and the version at its parent; the metadata is
the one answered at 304223, the parent of the first block. Every one of the 600 blocks executed
1014040 by its own record and decodes to its last byte, through `src/scale/block.ts` and through the
build `dist/scale/block.js` alike (`test/runtime-testnet-1014040-built.test.ts`). A made vector of
two Proxy.ProxyAdded records reads ValidatorActivation then Any, as the reference decoder reads and
writes it again, and the 1014039 line refuses it. No body and no channel is read, so the
settlement events the window holds are settlements without their proof. The block where 1014040
began is not known. RULES.md section 10 names this line as its recorded window exception.

No caller can change what was reviewed. `REVIEWED` and each line, `STATED_TABLE` with each pallet,
entry list and entry, `STATED_ENTRIES` and each pair, `STATED_CONSTANT_TABLE` and `STATED_CONSTANTS`,
`SCOPED_TABLES` with each scoped rule, pallet, entry and constant, `ABSENT`,
`PRIMITIVES` and `HASHERS` are frozen when their module loads, and `pinShape`, `decodeBlockEvents`,
`decodeStorageValue`, `storageKeyOf`, `decodeConstantValue` and `runtimeOfBlock` each answer a fresh copy of the line
(`reviewedCopy`), so a write to an answer changes nothing a later call pins
(`test/reviewed-frozen.test.ts`, not in this repository).

Which runtime reads a block. A block is in the encoding of the runtime that executed it, and
`System.LastRuntimeUpgrade` at the block names that runtime. `runtimeOfBlock` in
`src/scale/block.ts` reads those bytes, whole (a Compact<u32> spec version then a string spec
name, as each reviewed shape states the record), and the genesis hash of the chain the block was
read from, and nothing else. It answers a copy of the `REVIEWED` line of that spec reviewed for
that chain, or a refusal, which carries what the record names (`named`: the spec name and version
whenever the bytes are a whole record, null when they are no record), a fresh object each call.
Every caller hands in the genesis its own data answered at `chain_getBlockHash [0]`; the upgrade
watch hands in the genesis the status read now. The caller then takes that line's metadata by its sha256 and its
shape file, and the pin checks all of it again. Never the version or the metadata read at the
block itself: those answer for the next block, so at a block that carries an upgrade they name the
new runtime though the old one executed it. On the third recording
(`fixtures/recording-20261112080132-05842a6db1e9c890` (kept in the lab, not in this repository)) block 3528528 decodes under 1014014 with the
metadata recorded at its parent, to its 64 events, and 3528529 and 3530299 under 1014020, event by
event as the reference reads them (`test/upgrade-decode.test.ts`, not in this repository).

Storage values. `decodeStorageValue` in `src/scale/block.ts` takes the pin input, the pallet and
entry names, the SCALE bytes of each key part, the storage key that was asked (as the tape holds
it) and the answer: bytes, or null when the node held no value. It reads its input in this order,
each field once and only when its step comes: the pallet and the entry, strings of at most 256
characters, and an entry the reviewed shape does not state is refused before any other field is
read; then the pin input, and a block that does not pin is refused with the pin's reason; then the
key parts, read by index once the list holds exactly as many as the entry takes; then the key
asked, refused when its length is not the length of the key `src/scale/storage-key.ts` builds from
that entry and those parts (never turned into text) or when a byte differs, so a value is never
read under another entry or account, and no refusal prints it; then the answer, refused when it is
not null and not one whole value of the entry's type, a byte after it included, or undefined. The
six object-input pin doors (`decodeStorageValue`, `decodeBlockEvents`, `storageKeyOf`, `decodeConstantValue` and `escrowAccountOf` in `src/scale/block.ts`, together with `pinShape` in `src/scale/shape.ts`) trust no object they are
handed: an input that is not an object is a refusal; anything thrown while a field is read (a
getter, a Proxy trap) is a refusal with a fixed text, never the foreign error's message; bytes are
taken only from a real Uint8Array, known by its internal slot and never by its prototype (another
kind of typed array given `Uint8Array.prototype` is refused), measured from its own slots before anything is copied and
copied once by the typed array's own set, never through an iterator, its constructor or its
species, so a Proxy over one is refused; and a byte array past 16 MiB, a spec name or a genesis hash past 256 characters or a shape
file past 16 MiB of text is refused. Absent is an answer, never an error and never a zero the
chain did not send: a null answer for an Optional entry is the value null, and for a Default entry
the default bytes the metadata states for it, decoded; either way `stored` is false. Any answer with
bytes is `stored` true, even bytes equal to the default, so a caller can always tell a stored value
from a default. Numbers and accounts come in the decoder's forms: every integer past u32 a decimal
string, an account 0x and 32 bytes of hex.

Bounds on hostile input, the metadata included. Every exported function of `src/scale/` ends in a
value or a `ScaleError` (`pinShape`, `runtimeOfBlock`, `decodeBlockEvents`, `decodeStorageValue`, `storageKeyOf` and `decodeConstantValue` in a value that may be a refusal, and `escrowAccountOf` in an account hex string or `null`), for the inputs its
types allow, and the six object-input pin doors (`pinShape`, `decodeBlockEvents`, `decodeStorageValue`, `storageKeyOf`, `decodeConstantValue` and `escrowAccountOf`) for any input at all. Metadata or a value of more than 16 MiB is refused unread. A count is
refused when it claims more than the bytes left, before anything is read or built for it, so
nothing is sized from an untrusted length. A type nests at most 32 levels (`MAX_DEPTH`). One decode
takes at most `1024 + 8 * bytes` steps (`valueBudget`), one step for each type it visits, and a
step that succeeds builds no text. One `deriveShape` takes at most 1,000,000 steps and writes at
most 4,000,000 characters, every text it holds charged each time it is written (names found again,
field and variant names and the hex of defaults and constants included), so hostile metadata ends in
a `ScaleError`, never a `RangeError`; each name is built once, at most 2048 characters and 16
levels deep. The reviewed shape of spec 1014014 takes 9,994 steps and 108,590 characters
(`test/review-decoder.test.ts`). RULES.md section 9 states each bound. The fuzz tests in
`test/scale-fuzz.test.ts` count the steps of every decode against its bound.

The reference. `@polkadot-api/substrate-bindings` and `@polkadot-api/metadata-builders` are pinned
dev dependencies for tests only, and so is `@noble/hashes`. `test/reference.test.ts` parses the
recorded metadata with both decoders and compares the two whole, and decodes every recorded value
with both and compares them in one plain form. `test/review-decoder.test.ts` compares
them on seeded values of every type. The source scan refuses any src module that
imports them.

Offline, `npm test` covers: the reader, the hashes against published values, `@noble/hashes` and
the reference, the metadata parser on every kind and every refusal, the decoder's forms and limits,
the three storage keys read by hand, all twelve recorded blocks of events with the numbers read by
hand at block 3479299, the shape pin and its refusals, the type closure, the reference, hostile
bytes, and the review's defects, gaps and held attacks. On the third recording,
`test/upgrade-storage.test.ts` (not in this repository) decoded our twelve records at 3528527 and at 3530299 under each
block's own runtime (the same bytes and values both sides, each the reference's), and the deny list
test's reads at 1014014 held to its results file. On the second recording
(`fixtures/recording-20261112004113-0b2b505d2d4b703b` (kept in the lab, not in this repository)), `test/storage-values.test.ts` (not in this repository) decoded all 28
storage reads through `decodeStorageValue` (22 of the session, nonce, breaker and channel entries,
6 of System.Events) and holds each of the 22 to what two devnet session tests recorded in
their `results.json` files. Every field of every one of the 21 stored entry values has a source,
named in `FIELDS` there: 99 fields a results file gives (the session's terms in the steps' own
words, spent and epoch_spent after each step, expires_at, allowed_pallets, active after the revoke,
the nonce, the breaker after steps 4, 6 and 7, our channel after force_open, its state after
expire_force_open), 2 the first recording's ToplocEvidenceSubmitted event gives (the gateway's
miner), and 72 marked READ, held to the reference decoder's decode of the same bytes; each whole
value is compared with the reference too, and the bytes decoded with the fixture tape's own text.
The six System.Events reads are held to the test records: four to the sha256 the escrow file gives
of the value, and all six to their step's outcome event at its extrinsic index, success or the
module error the file names. An assert that rests on a chain rule and not on a results file is
marked RULE there (a refused call leaves the record as it was, compared block with block). Every
prefix of every stored value is refused, and every bit flip of each value of at most 512 bytes, and
of each larger one the bit at its byte index mod 8 in every byte, ends in a value or a `ScaleError`
within its budget.

## Published readings

A reading was published as a folder of the form below, and the reader contract still reads a
folder of that form. Nothing publishes now. Readings taken from such folders are kept in
`fixtures/published-*`. A published folder held block
heights, hashes, service health and what the RPC answered to read calls. It held no key and nothing
personal.

| Path in a published folder | What |
|---|---|
| `latest/` | the output folder of the newest published run: `snapshot.json`, `status.json`, `escrows.json`, `census.json`, `drift.json`, `upgrade.json`, `snapshots.jsonl`, `tape.jsonl`, `run.json` and `SHA256SUMS`. Each published run replaced it whole |
| `log/<UTC date>.jsonl` | one snapshot per line, one line for each reading published that day, as the run's `snapshots.jsonl` holds it. Read in name order, the day files are one hash chained log: each line names the hash of the line before it. The readings published before runs kept memory are each `seq` 0 with no `prev_hash`, at the start of the log |
| `recordings/<id>/` | one recording each: `tape.jsonl`, `run.json` and `SHA256SUMS`, written once ([Recordings](#recordings)) |

A run was published only when it wrote a truthful snapshot (exit 0, or exit 3 for a reset
signal) and its line followed the log's last line. So `latest/` is the last reading published,
and can be old: check its time.

No address serves a `latest/` folder now. A reader who has one, from a run made by hand, reads its
files from that folder.

`status.json` holds `reset_detected`, `conflicts`, the heights and each service's health. Its trust
is `"trusted RPC"`: one RPC endpoint was trusted. It is not proof. A reader must check
`observed_at` and refuse a stale reading. `judgeLatest` in `src/published.ts` is the reader
contract: given the text of every file in `latest/`, a time it trusts as now and the oldest age it
accepts, it says whether the reading may be used, and the reset signal it holds. It refuses, and
reads no further, when:

1. the files are not exactly the ten above (a `latest/` written before the upgrade watch, nine files
   and no `upgrade.json`, is refused until the next run replaces it),
2. a file differs from its line in `SHA256SUMS`, or `SHA256SUMS` is not in the written form,
3. `snapshot.json` is not JSON in the written form, breaks a check in `src/snapshot-check.ts`, fails
   its hash check, or its trust is not `"trusted RPC"`,
4. a feed or `snapshots.jsonl` is not the one the snapshot gives, or `run.json` is not a
   `flop-observatory/live-run@1`, names another snapshot or another exit (3 with a reset signal,
   else 0), or does not name the log line the snapshot follows (`history.last_hash` equal to its
   `prev_hash`, or a first run and `seq` 0),
5. the snapshot's `observed_at` or its status's is after now, or older than the limit.

It is pure: it reads no file, clock or network. It does not read `log/`: a reader who wants the
chain reads that folder with `readHistory` in `src/history.ts`. The sums show the files are the
ones that were checked when the reading was published. They do not show the reading is true. A copy can be old, which is one more
reason to check the time.

## Rules

[RULES.md](RULES.md) is the spec: unknown is never good news, only finalized events on the pinned
genesis are evidence, gateway reports are not chain proof, settlement says nothing about output
quality, partial counts are never complete, and nothing signs, spends or writes.

The two interfaces other packages import are in [interfaces/](interfaces/).

## Layout

| Path | What |
|---|---|
| `src/status.ts` | network status, reset, stale and conflict detection |
| `src/escrow.ts` | escrow state from finalized events |
| `src/channel-cost/` | reads recorded channel steps and transaction fees, assesses the starting wallet, and compares fees at a recorded target level in `fee-projection.ts` |
| `src/census.ts`, `src/drift.ts` | event census and spec drift |
| `src/store.ts`, `src/feed.ts`, `src/page.ts`, `src/mcp.ts` | snapshot log (one file, or split by day), feeds, page, MCP |
| `src/history.ts` | the earlier snapshots a snapshot is built on, and the case a published log is in |
| `src/guard.ts` | the read-only guard every transport must pass through |
| `src/transport.ts` | the one interface a live read goes through |
| `src/net.ts` | the live transport: the guard and the allow list (`src/rpc-address.ts`) before every send, time and size limits, one socket |
| `src/tape.ts` | the recording of a live run, and its replay, which refuses any request that is not next |
| `src/rpc-head.ts`, `src/live-source.ts` | the RPC answers turned into a head, and the Source over a transport |
| `src/upgrade-watch.ts` | the two reads at the finalized head turned into the upgrade watch, and its comparison with the one before |
| `src/network-profile.ts` | network profile definitions (`devnet` and `testnet`) for live runs and static live-page rendering |
| `src/live-run.ts`, `src/live-bin.ts` | one live run and its files, and the command |
| `src/live-page.ts`, `src/live-page-bin.ts` | offline public static site builder from a verified live reading folder (and optional `--board-recording`) with withheld-account enforcement |
| `src/payment-check.ts`, `src/record-payment.ts`, `src/fee-level.ts`, `src/miner-board.ts` | offline testnet settlement verification, read-only payment bundle recorder, recorded block fee-level reader, and recorded miner participation board |
| `src/net-root.ts` | the one module that names the real socket class and HTTP call: the live command (`src/live-bin.ts`), the recorder (`src/record-bin.ts`) and `record-payment` in `src/cli.ts` take their transport from it |
| `src/sums.ts` | the one form of `SHA256SUMS`, and the check of a folder against it, for the runs that write it and the readers that check it |
| `src/run-command.ts` | what the live run and the recorder share: exit codes, flags, `SHA256SUMS` over the folder, how the command ends |
| `src/strict-refusal.ts` | the one line on stderr by which a command given `--strict-finality yes` refuses: a fixed label, then the message as one JSON string in printable ASCII, written whole before the command ends |
| `src/requests.ts`, `recordings/requests.json` | the request list's form, and the lab's list to be recorded next (`recordings/requests.json` is not in this repository) |
| `recordings/requests-inputs.json`, `test/helpers/requests/` | the inputs of the seventh list (`recordings/requests-inputs.json` is not in this repository); `core.ts` and the five shipped plan modules `list-2.ts` to `list-6.ts` (`test/helpers/requests/list-7.ts` is not in this repository) |
| `test/helpers/batch-answer.ts`, `scripts/fill-rerun-results.mjs`, `test/helpers/rerun-fill.ts` | strict `state_queryStorageAt` batch-answer reader (`test/helpers/batch-answer.ts`, shipped here), and the lab fill of the session rerun's `results.json` from the fourth recording (`scripts/fill-rerun-results.mjs` and `test/helpers/rerun-fill.ts` are not in this repository) |
| `scripts/fill-encoder-results.mjs`, `test/helpers/encoder-fill.ts`, `test/helpers/recorded-encoder.ts`, `test/helpers/block-fill.ts` | lab fill helpers for the encoder test's `results.final.json` from the fifth recording (all four files are not in this repository) |
| `scripts/fill-batch-recorded.mjs`, `test/helpers/batch-fill.ts` | lab fill of `devnet-run.recorded.json` from the seventh recording (both files are not in this repository) |
| `scripts/write-miner-list.mjs`, `test/helpers/miner-list.ts`, `test/helpers/recorded-batch.ts` | lab writer of `listed.json` from the seventh recording's key listings and its recording reader (all three files are not in this repository) |
| `scripts/ts-resolve.mjs`, `scripts/write-requests.mjs`, `test/helpers/requests-list.ts` | Node type-stripping `.js`-to-`.ts` import hook (`scripts/ts-resolve.mjs`, shipped here), and the lab writer of `recordings/requests.json` (`scripts/write-requests.mjs` and `test/helpers/requests-list.ts` are not in this repository) |
| `src/record-run.ts`, `src/record-bin.ts` | one record run and its files, and the command |
| `src/recording.ts` | the reader contract for a recording |
| `src/scale/`, `src/hash/` | the decoder, pure: reader, hashes, metadata, decode by type, storage keys, events, the shape pin and the `src/scale/block.ts` entry module ([Decoder](#decoder)) |
| `shapes/` | the reviewed shape files, one for each runtime spec the decoder may read, and the diff of each against the one before |
| `scripts/shape-diff.mjs` | what differs between two shape files for the fields the script follows: types compared by structure, but a type reached only through a type parameter is not followed (see the header of the script) |
| `scripts/write-shape.mjs`, `test/helpers/shape-file.ts` | lab writer and compare tool for a reviewed shape file from recorded metadata via `test/helpers/recorded-upgrade.ts` (`scripts/write-shape.mjs`, `test/helpers/shape-file.ts` and `test/helpers/recorded-upgrade.ts` are not in this repository) |
| `src/published.ts` | the reader contract for a `latest/` folder ([Published readings](#published-readings)) |
| `src/snapshot.ts`, `src/cli.ts` | one pass and the command line |
| `src/snapshot-check.ts`, `src/mcp-bin.ts` | every check a snapshot must pass before the MCP binary serves it, each by name, and the binary that reads, checks and serves it |
| `src/own.ts` | the one way src reads a data record by a key only known at run time |
| `src/files.ts` | the one way src reads a file it is handed: a regular file only, opened without waiting, so a named pipe is refused instead of blocking |
| `tools/recount.py` | independent census recount, written from RULES.md alone |
| `fixtures/` | saved scenarios; `meta.json` says which values are real and which are made up; `live-*` and `memory-*` are synthetic tapes; `published-*` are real published readings, with their provenance; `recording-*` are real recordings, byte for byte, each with the request list it was made from: this repository holds the first (compute channel events) and the sixth (the two channel settles); the second, third, fourth, fifth and seventh stay in the lab and are not in this repository |
| `mutants/` | fault-injection rows and named test files (some historical rows reference test files not in this repository or stale snippets and are not current coverage) |
| `test/setup.ts` | the runtime block on every network and process path, its one exemption (`runShell`, for `test/publish-shell.test.ts` only, a file that is gone and not in this repository, so no file uses it), the leftover attempt check, and the attempts journal |
| `test/global-setup.ts`, `scripts/attempts-check.mjs` | the journal check once every test file has ended, and again after the run |
| `scripts/tracked.mjs` | the copy of exactly the tracked files that the mutation runner and the canary work in |
| `scripts/is-main.mjs` | the check a script makes before it runs its command, by real paths, so a run through a symbolic link still runs |
| `package.json` scripts | `npm run check` typechecks, builds, and runs the tests; the former `scripts/check.sh` is not shipped |
| `scripts/mutate.mjs`, `scripts/mutate-why.mjs`, `scripts/mutate-canary.mjs` | the mutation runner and its stderr formatter (`scripts/mutate.mjs` and `scripts/mutate-why.mjs`), plus its lab self-test (`scripts/mutate-canary.mjs` is not in this repository) |
| `test/helpers/interleaved-fastest.ts` | the timing ratio of the wall clock tests: the fastest of 15 interleaved samples of each case, never decided early, its clock an argument (`test/interleaved-fastest.test.ts`) |
| `tsconfig.json`, `tsconfig.check.json` | the build (`src` only, with declarations) and the typecheck (`src` and `test`) |
| `package.json` `exports`, `test/package-exports.test.ts` | what another package may import: `channel-cost`, `recording`, `scale/block` and the shape files ([Decoder](#decoder)) |
| `scripts/canary.mjs` | the harness canary |
| `scripts/check-lib.sh`, `scripts/check-canary.mjs` | the step runner, signal handling and finalize of the check, and the canary that cuts it on a driver of its own |
| `scripts/fee-inventory.mjs` | after building, run `node scripts/fee-inventory.mjs ROOT [ROOT ...]` to list fees from saved recordings and summarize fee-rule replay by runtime |
| `scripts/compare-recount.mjs` | TypeScript census against the Python recount, per fixture |
| `scripts/cli-checks.mjs` | historical lab end-to-end command-line check script (not in this repository) |
| `scripts/source-scan.mjs` | the syntax tree scan of src and its self-test |
| `scripts/consistency.mjs`, `scripts/consistency-canary.mjs` | page, feeds and MCP against the snapshot (`scripts/consistency.mjs`), and its lab tamper canary (`scripts/consistency-canary.mjs` is not in this repository) |
| `scripts/mcp-transcript.mjs`, `scripts/mcp-exchanges.mjs` | drives the real MCP binary over stdio, and the exact list of exchanges the output check holds the transcript to |
| `scripts/check-release-cut.mjs` | plain-filesystem standalone release-cut and package hygiene check (no `.git`, `node_modules` or unpinned symlinks) |
| `scripts/replay-1014049-note.mjs`, `scripts/note-fees.mjs`, `scripts/note-recordings.mjs` | offline replay and helper modules for the `flop-testnet` `1014049` runtime switch, fee examples, evidence totals and multiplier bundles |
| `scripts/test-cost-reader.mjs`, `scripts/test-first-five-minutes.mjs`, `scripts/test-package-description.mjs`, `scripts/test-payment-contract.mjs`, `scripts/test-payment-example.mjs`, `scripts/test-payment-quickstart.mjs`, `scripts/test-payment-refusal-guide.mjs` | Node `--test` integration and documentation suites covering `channel-cost`, the top quickstart guides, package metadata, `check-payment`, `fee-level`, `replay-1014049-note.mjs` and `PAYMENT-REFUSALS.md` |
| `scripts/timings.mjs` | per-step timing summary formatter for check runs |
| `scripts/test-report-check.mjs` | historical lab test-count report checker (not in this repository) |
| `test/test-counts.json` | whole-tree test counts and SHA-256 hashes of newline-separated full test names in run order, by file. Five lab test files are omitted from the standalone export. |

## Offline recording reader

After `npm ci` and `npm run build`, save the example as `read-run.mjs` in
`observatory/`, or in a workspace that depends on `flop-observatory`. Pass the
recording directory, the original request-list file, and the endpoint you
expected when the recording was made.
For example, a testnet recording uses the endpoint argument
`'rpc wss://testnet.flop.network'`, including the prefix and space.

```js
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { readAnsweredRecording } from "flop-observatory/recording";

const [dir, listPath, expectedEndpoint] = process.argv.slice(2);
if (!dir || !listPath || !expectedEndpoint) {
  throw new Error("Usage: node read-run.mjs RUN_DIR REQUEST_LIST EXPECTED_ENDPOINT");
}
const files = Object.fromEntries(["run.json", "tape.jsonl", "SHA256SUMS"].map(
  name => [name, readFileSync(join(dir, name), "utf8")],
));
const listText = readFileSync(listPath, "utf8");
const result = readAnsweredRecording(files, listText, expectedEndpoint, basename(dir));
if (!result.usable) throw new Error(result.refused.join("\n"));
for (const call of result.calls) console.log(call.seq, call.method, call.result);
```

From `observatory/`, this reads a recording that comes with this repository:

```sh
node read-run.mjs fixtures/payment-456258-with-channel/runs/channel-456258 \
  fixtures/payment-456258-with-channel/lists/channel-456258.json 'rpc wss://testnet.flop.network'
```

The reader compares the supplied texts with the manifest and the original list
digest. Preserve whitespace and line endings. It checks the recorded endpoint
against your expectation, checks call order and counts, and refuses the entire
run if any RPC call returned an error. A successful RPC result can be `null`.
Each accepted call includes its zero-based sequence and one-based tape line.
The directory name in this example supplies a label for finding that line again.

Anyone who can replace the recording can also replace its manifest. Establishing
chain state, finality, or the meaning of a payment requires separate evidence.

## Channel cost

From the observatory directory with dependencies installed:

```sh
npm run build
node dist/cli.js channel-cost --network testnet --recordings fixtures/testnet-1014040-window --channel 0x08cddf16b135f98e3fd70ec35e2b377699cb44683fdefd78fb5a64885b151efa
```

`channel-cost` says what one compute channel cost, from saved testnet recordings only. It reads no
network and holds no key. It signs and sends nothing.

- `--recordings` names a folder with `lists/` (the request lists) and `runs/` (one recording per
  list), as in `fixtures/testnet-1014040-window`. Each run is read with the offline recording reader above,
  against the endpoint `rpc wss://testnet.flop.network`.
- Each block's events are decoded by the reviewed decoder, in the runtime that
  `System.LastRuntimeUpgrade` at that block names.
- The view joins the channel's events to the fee events of the same extrinsic. It prints each
  party's fees, what it received and its net, and what the view cannot see.
- `--format json` prints the same result as JSON. The default is text.
- Add `--wallet RAW` to assess a starting balance in raw units against the recorded steps of this
  channel. Each fee excludes the tip and covers the whole extrinsic that emitted the named event,
  including wrapper work. The wallet must cover the fee and any escrow locked while leaving the
  existential deposit available. A refund cannot fund the extrinsic that reports it.
  A `ChannelOpened` event with one `OfferAccepted` for the same channel in the same extrinsic
  counts as one opening step. When `ChannelOpened` acknowledges an earlier `ForceOpenRequested`,
  any additional escrow locked at acknowledgement is UNKNOWN.
- Each wallet row gives its block, parent multiplier, dispatch weight, fee evidence and a YES, NO
  or UNKNOWN. Missing exact-parent evidence or an unreviewed term gives UNKNOWN and a reason.
  FLOP equivalents use the recording’s own system_properties answer when it identifies the unit.
  The result applies only to these recorded steps and levels.
- With `--wallet`, you can join steps from two original recording folders. Run
  `node dist/cli.js channel-cost --recordings OPEN_DIR --join-recordings CLOSE_DIR --channel ID --wallet RAW`.
  Either order works. In citations, `input-1` names the first folder and `input-2` the second.
  The decision covers the supplied steps at their recorded costs. Gaps leave ancestry and intervening
  activity unproved. Neither session head proves finality. Missing parent terms stay UNKNOWN.
- To compare a wallet at a recorded target level, add `--fee-at TARGET_DIR` to
  `channel-cost --wallet RAW`. Supply the target header and its child and parent height lookups,
  genesis, child execution marker, parent metadata and parent NextFeeMultiplier. The target does
  not need channel events. JSON keeps the observed wallet and adds a separate `projection`.
  Base and length charges stay fixed; only the weight charge can scale. No testnet fee rule has
  passed whole-runtime replay. A target multiplier can therefore be known while its fee and
  wallet decision are UNKNOWN. Capped and refunded calls are outside the projection.
- A local script can import `readBlocks` for one recording folder or `readJoinedWalletBlocks` for
  two wallet recording folders, along with `view` and `render`, from `./dist/channel-cost/index.js`.

Its limits:
- Blocks not in the recordings, calls it cannot decode, and costs off the chain are not counted.
  What it cannot see is UNKNOWN, never 0.
- It holds recorded events only. It does not rehash a header and does not prove finality.
- A recording that is missing a file, names another endpoint or disagrees on metadata is refused
  whole, before anything is printed.
- A second settlement for the same role needs a separate escrow transfer. If the receipt is missing, the account total is UNKNOWN. When different roles share one matching transfer, this cost view can report it once at account level.
- A channel event with no channel id may be another channel's. Its phase counts as mixed, and that
  phase's fee is not credited to anyone.
- The view reads one unit, the decoder's raw base units. An event that names a unit of its own
  (`amount_unit`) is refused whole.
- A settlement, fee accrual or refund amount is summed only when it is a canonical integer: digits,
  with no sign and no leading zero, as the payment check reads one. Any other spelling leaves that
  receipt and its net UNKNOWN, with the reason, even when a transfer spells it the same.
- A fee's `actual_fee` is summed by the same rule. Any other spelling leaves every party's fees seen
  and net UNKNOWN, prints that fee as UNKNOWN with the reason, and leaves the total of fees without
  a unique channel UNKNOWN. In the JSON that fee's `amount` is null, with its `reason`: the
  spelling as recorded is not presented as an amount. A fee with a canonical amount has no `reason`.
- A claim that names no account of its role (a settle with no miner, a refund with no agent), when
  these blocks name no account of that role, is placed on no party. It prints on its own line, its
  receipt UNKNOWN with the reason. It is never dropped.
- Every reason an account's receipt is UNKNOWN is printed. A later reason does not replace an
  earlier one.
- If a phase that names the channel has a fee the view cannot place, every party's fees seen and
  net are UNKNOWN, not 0.
- The recordings come from one RPC node. They show what that node answered, not what the network
  agreed.
## Miner board

```sh
npm run build
node dist/cli.js miner-board --recordings fixtures/testnet-1014040-window --ours <file> [--network testnet] [--format json] [--sources <miner account> | --fact-sources <fact>]
```

`miner-board` prints one row per miner account from the ComputeChannel events of one recorded window: a folder with
`lists/` and `runs/`, read by the same reader as `channel-cost`. It reads the recording's files, and the shape file of each runtime the
recording holds, from `observatory/shapes`, and the `--ours` file. Nothing else. It
makes no network call, holds no key, signs nothing and writes nothing. The heights must be contiguous. A field the
board reads that is not recorded as its kind (a settlement's `cooperative` not true or false, say) refuses the window
whole; it is never read as 0 or false.

Each row names its recording and span and counts:

- channels opened, and how many acknowledge a force open asked in the window;
- force opens asked in the window, joined by `channel_id` to what followed: opened, expired, or no outcome by the
  window's end;
- force open expiries whose ask is not in the window, kept apart;
- settlements, and how many carry `cooperative` true; timeouts; channels still open at the window's end. A close is
  joined to the open of the same channel. A close whose open is not in the window has no miner, and is counted in the
  board's facts as UNKNOWN;
- distinct payers, and channels whose payer is the miner;
- the smallest and largest escrow, in raw units. One native FLOP is 10¹⁸ raw units; the miner board still labels the conversion `Raw units per FLOP: UNKNOWN` in its output and does not convert the recorded amounts.

Accounts, by the owner's rule: a miner's account shows on its row, as it is public on chain. A payer's account is
never kept or printed; payers are counts only. `--ours` names a file of the operator's own accounts, one per line:
each is withheld from every row, and the board prints only how many rows it withheld. The file is required, may be
empty, and is never printed. The board cannot tell on its own whether an account is anyone's own.

Result quality is UNKNOWN on every row: the chain records settlement, not answer quality. The board cannot say who is
behind an account. `--sources` prints, for one miner's row, the tape file, seq,
event index and field behind each number. `--fact-sources` prints the same for one of the window's facts:
`settledMinerUnknown`, `timedOutMinerUnknown` or `askedNoOutcomeDeadlinePassed`. `miner-board` also accepts `--network testnet` (`testnet` is the default and only accepted value).

`--strict-finality` takes `yes` or `no`. The default is `no`.

`no`, and an omitted flag, do not call the strict board command.

`yes` calls the strict board command.

The board view prints `status: UNKNOWN`.

When no recorded block has a chain, the linked count and the not linked count are `UNKNOWN`.

It prints the same disclosure sentence.

A throw on that path is the same strict diagnostic line and exit 2.

## Payment check

```sh
npm run build
node dist/cli.js check-payment --recording fixtures/payment-318078 --channel 0xf7baf1ba6dbcedc32cf3a67e370c2260d295bc2a59539487811065c52f638179 --amount 0.085
```

`check-payment` asks one question of one saved recording: does the block hold a settlement for this channel and a matching escrow transfer for the expected miner payout? It reads the recording's
files (and the supplied `--receipt` file when given) and nothing else. It makes no network call, holds no key, signs nothing and writes nothing.
The default output is JSON. Use `--format text` for a receipt with the evidence for each field (or `--format human` to show FLOP beside raw integers). On the receipt every UNKNOWN is followed by its reason in parentheses. `check-payment` also accepts `--network testnet` (`testnet` is the default and only accepted value).

The separate refusal fixture `fixtures/payment-396572` (not either passing quickstart recording) contains a settlement but lacks the metadata read at its parent. The command refuses that recording. Supply a recording that includes `state_getMetadata` at the exact parent hash. `--amount` is optional. Without it every value is read the same, and the expected payout, `matchesExpected` and their receipt lines are UNKNOWN with the reason "no --amount given". When given, `--amount` is a plain decimal in FLOP, up to 18
decimal places. A sign, an exponent, more places than 18, or a value of 2^128 raw units or more is
refused. `--channel` is `0x` and 64 lower case hex digits.

To see FLOP beside each exact native amount, run `node dist/cli.js check-payment --recording fixtures/payment-456258-with-channel --channel 0xb9cf90c5cbe33c93aa50e8d97bb270efb78a38e130cfa8ff4095f572aea7f6ba --amount 2.975 --format human`. The miner payout reads `2975000000000000000 (2.975 FLOP)`. Missing amounts keep their evidence and UNKNOWN reason.

What it does, in order:

- Reads `--recording` (`paymentCalls` in `src/payment-check.ts`) as either a multi-run payment bundle (`lists/<name>.json` paired with `runs/<name>/{run.json,tape.jsonl,SHA256SUMS}`, as written by `record-payment` and used by every passing payment fixture including `fixtures/payment-318078` and `fixtures/payment-456258-with-channel`) or a single-run recording folder (`requests.json`, `run.json`, `tape.jsonl` and `SHA256SUMS` in the same folder, as in the refusal fixture `fixtures/payment-396572`), checking each run through `readAnsweredRecording` against the endpoint `rpc wss://testnet.flop.network`. A run with a failed call or a file that does not match its sums is refused.
- Needs exactly one `System.Events` read in it, and takes that block's hash, header and height from
  the same recording.
- Names the runtime that executed the block from `System.LastRuntimeUpgrade` at that hash, through
  `runtimeOfBlock`. The [reviewed rows](src/scale/shape.ts) list the exact runtime and genesis. This tree includes testnet 1014035, 1014039, 1014040, 1014042, 1014047 and 1014049. This tree also includes testnet 1014057, and testnet 1014058 as a runtime only: its channel records are withheld. Other rows require their own review.
- Requires metadata recorded at the payment block’s parent hash and decodes the block’s events with it.
- Accepts the reported head’s direct parent link to the payment block. A different head at or above that height without the link refuses when its header is present.
- Looks for the `Settled` event of the channel. One is `settled`. None is `not seen`. Two are refused.
- Lists the fees of the settling extrinsic: `ValidatorFeeAccrued` and `AuditFeeEarmarked` of the
  same channel, and `TransactionFeePaid` of that extrinsic. The transaction fee is left out when the
  extrinsic holds events of a second channel, since its share is then unknown.
- Compares the uniquely matched escrow-to-miner transfer, in raw base units, with the amount you gave, exactly. One unit apart is a
  mismatch.
- Checks ancestry using recorded hashes and heights (see below).

The fields of the answer:

| Field | Meaning |
|---|---|
| `status` | `settled` or `not seen`. `not seen` means no such event in that one block. It does not say the channel was never settled or never paid |
| `minerPaidRaw`, `matchesExpected` | the amount supported by a unique escrow-to-miner transfer in the settlement phase, and its comparison to the caller amount. Missing transfer or recipient evidence, or no `--amount`, gives null |
| `fees` | the fee events found, each with its kind, raw amount and event index. A fee not listed is unknown, never 0 |
| `atOrUnderFinalizedHead` | `true`, `false` or `null`. `null` is unknown |
| `sourceSeq`, `hash`, `height` | the tape call the events came from, and the block's hash and height as the recording gives them |
| `evidence` | the limits, in words, as the command states them |

For the complete JSON answer shape (every nested key, type, enum value, evidence source, and null condition), see [PAYMENT-JSON.md](PAYMENT-JSON.md).
For every refusal message, exit code, and `UNKNOWN` reason with next steps, see [PAYMENT-REFUSALS.md](PAYMENT-REFUSALS.md).

Limits. Read them before you rely on a result:

- It is one node's recording. It shows what one RPC endpoint answered, never chain state
  (RULES.md section 8). Anyone who can replace the recording can replace its sums too.
- It is no consensus proof. Nothing here checks a signature, a validator set or a header hash, and
  `atOrUnderFinalizedHead` is not finality.
- A matching reported head hash supports the comparison. A different head below the payment height excludes it. A direct child naming the payment block as parent supports ancestry. With a different reported head and a missing or null header, ancestry is unknown. The separate refusal fixture `fixtures/payment-396572` lacks parent metadata and is refused. The
  heads of the two companion recordings `fixtures/payment-396572-head-a` and
  `fixtures/payment-396572-head-c` are joined to it by `test/payment-boundaries.test.ts`, not by the
  command.
- It reads one block. A settlement in another block, or a payment by another route, is not seen.
- It says nothing about what the miner delivered or whether the payer was right to pay
  (RULES.md section 2: settlement says nothing about output quality).
- The amount you give is trusted as the amount you expected. The command does not say where it
  came from.
- Validator and audit fee events have no payer field. A transaction fee identifies its payer.

The flop-testnet 1014042 shape is shapes/flop-testnet-1014042.json, SHA-256
7f91c488b311d26d6f7984b352c17938e56bd17264a1896a3c6e34e28b21a1c5 (7f91c488...a1c5).
Its 501008 metadata bytes have SHA-256 ad65bef0eccea8e848ef69ae5ab99700e13156788728cb4a2a784c9044294cd0.

The flop-testnet 1014047 shape is shapes/flop-testnet-1014047.json, SHA-256
893c673d88620dd88637143f088ffdf2c277c8adcf49c6d93fd041ad2c8bfd6a (893c673d...fd6a).
Its 503668 metadata bytes have SHA-256 a796db3dac165c1096650c2f8f50021196eb46260febe00596123f15dc05ba33.

The flop-testnet 1014049 shape is shapes/flop-testnet-1014049.json, SHA-256
a5bcfbc8a1c647feec17b34463e1054456bd61b288c7cb7554e6be70c2233585 (a5bcfbc8...3585).
Its 507590 metadata bytes have SHA-256 b3cb09f811e244396085f184a266a31293b4d63c43d798ce5b90efe4b289b128.

The flop-testnet 1014057 shape is shapes/flop-testnet-1014057.json, SHA-256
0528373c5d66ce2f6cc964818a2dc969d238b7004eae0b1c20a9d4c721aaece8 (0528373c...ece8).
Its 513805 metadata bytes have SHA-256 013a786e3a7d14d959a93afdd2731a231bb6447ab79727ef372298235a4b6602.
Carrier block 1497059 still executed 1014049. The first execution block is 1497060.
These answers come from one node. They are no consensus proof.

The flop-testnet 1014058 shape is shapes/flop-testnet-1014058.json, SHA-256
d6f657bcdefabb3affc919cf0cd8cb4204e250a564f60d7a5984ace162d6ba05 (d6f657bc...ba05).
Its 524440 metadata bytes have SHA-256 55a6acd2ef7620dac32a8757fbf3184dc1cb5cb9ffffc4c3261171e3e54785cf.
Carrier block 1769695 still executed 1014057. The first execution block is 1769696.
The line admits the runtime only: no channel record of 1014058 has a reviewed decoder, so every channel value
at that runtime is withheld, and its metadata has to be read at the exact parent block.
These answers come from one node. They are no consensus proof.

On the reviewed 1014042, 1014047 and 1014049 testnet shapes, the constant reader decodes
`Balances.ExistentialDeposit` from pinned metadata as a 16-byte unsigned integer.
All three recordings give `10000000000000000` raw units. A missing or unreviewed
parent runtime leaves the deposit unknown for that step.

## Public static page builder (testnet default)

Both `live-bin.js` and `live-page-bin.js` are read-only and make zero wallet, key, or signing calls:

```sh
# 1. Capture a verified reading folder (`--network testnet` makes 0 HTTP calls; devnet is optional)
node dist/live-bin.js --network testnet --out /tmp/obs-live --log /tmp/obs-log

# 2. List the public accounts to withhold, one per line. An empty file withholds none
touch accounts.txt

# 3. Build a static `site/` folder offline after `judgeLatest` and withheld-account checks
node dist/live-page-bin.js \
  --recording /tmp/obs-live \
  --out /tmp/obs-site \
  --ours accounts.txt \
  --now "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --network testnet \
  --max-age 3600
```

- `--now` is the time the reading is judged at, here the current UTC time. A reading observed after it, or more than `--max-age` seconds before it, is refused.
- `--ours` is required (one SS58 or 64-hex account per line; comments start with `#`); any malformed entry exits `2`, and any matching account found in `index.html` or any JSON artifact exits `4` before writing `site/`.
- Optional `--board-recording <dir>` is added to the last command. It supplies a recorded testnet window for `miner-board` and is the input that causes `buildPublicSite` (`src/live-page.ts`) to emit `board.json` (omitted when `--board-recording` is not passed).
- Every figure cites its verified source (`status.json`, `upgrade.json`, `snapshot.json`, `run.json`, and `board.json` when `--board-recording` is supplied), unknown or unconfigured reads stay blank grey (`unknown`, never `ok` or `0`), and `SHA256SUMS` covers every emitted file.

`--strict-finality` takes `yes` or `no`. Omitted, or `no`, does not build the strict site. `yes` changes only the miner board
and `board.json`, so without `--board-recording` it writes the same files as `no`, with no notice.

Before it writes, the strict site refuses when a file other than the miner board block speaks of strict finality. The result code is 4 and the reason is `refused: strict finality outside the miner board`.

That refusal is printed as one stderr line, `flop-observatory: strict diagnostic: "refused: strict finality outside the miner board"`, and the exit code is 4.

The words that count are `strict` and `finality` with the whitespace the expression lists, also after tags are removed and one decode.

## Compare a settlement with the recorded fee split

Append `--fee-split testnet-1014042` to a `check-payment` command. The comparison is available in all three output formats (`text`, `human`, and `json`), with or without `--amount`. It compares the miner transfer, validator fee, audit earmark and burn to the 85%, 14%, 1% and 0% observed at blocks 456258 and 461430. The comparison uses the recording’s own executing runtime. A complete, exactly representable split gives SAME or CHANGED. UNKNOWN explains missing evidence or fractional baseline raw units. The settlement transaction fee is separate. See [the JSON fields](PAYMENT-JSON.md#optional-settlement-fee-split).

## Read the fee level of a recorded testnet block

Run `node dist/cli.js fee-level --recording DIR` against a local payment bundle. The header identifies the parent whose fee multiplier priced this block. New `record-payment` bundles append one parent-state read of `TransactionPayment.NextFeeMultiplier`. Missing and null answers print **UNKNOWN**. A stored value requires a reviewed runtime shape that admits the entry.

On an admitted runtime the report lists each observed transaction fee, including fees on failed extrinsics. Each row names the block's extrinsic index and the fee and outcome events in its tape. “Fee including tip” already includes the tip. Escrow transfers and settlement distributions are separate. Direct settle and force-open attribution requires a reviewed reader for the signed outer call. Until it is available the fee rows are unclassified. A historical fee is a measurement at the recorded height. Pricing a different call also depends on its weight, encoded length and tip.

## Runtime 1014047

On FLOP testnet, the state after block 745003 reported 1014042. Its child, block 745004, first reported 1014047 after execution. Use the parent metadata to decode a block’s calls. Metadata at blocks 745003 and 751534 shows changes to hardware calibration and evidence registration fees.

### Metadata at blocks 745003 and 751534

| Item | Added | Removed | Changed |
|---|---:|---:|---:|
| Calls | 3 | 0 | 20 |
| Events | 2 | 0 | 1 |
| Storage entries | 4 | 0 | 1 |
| Constants | 1 | 0 | 1 |
| Errors | 8 | 0 | 0 |

- `HwCalibration` adds calls `declare_gpu_inventory`, `request_recovery_renewal` and `confirm_hardware_revalidation`. It adds events `HardwareRevalidationAttested` and `RecoveryRenewalRequested`, plus storage maps `DeclaredGpuInventories`, `HardwareRevalidationAt`, `PendingHardwareAttestation` and `RecoveryRenewals`. The reason in `BenchmarkCapInvalidated` gains `DeclaredGpuInventoryChanged`.
- `HwCalibration` adds errors `MinerNotRegistered`, `InvalidGpuInventoryRemark`, `BurstPredatesHardwareChange`, `HardwareAttestationRequired`, `UnexpectedHardwareDeclaration`, `CalibrationVersionChanged`, `CalibrationPredatesRecovery` and `CalibrationVersionExhausted`.
- The calls counted as changed embed `RuntimeCall`, which now admits the added calls. They are `FlopSessionKeys.execute_via_session`, `Multisig.{as_multi,as_multi_threshold_1}`, `Proxy.{proxy,proxy_announced}`, `Scheduler.{schedule,schedule_after,schedule_named,schedule_named_after}`, `Sudo.{sudo,sudo_as,sudo_unchecked_weight}` and `Utility.{as_derivative,batch,batch_all,dispatch_as,dispatch_as_fallible,force_batch,if_else,with_weight}`. At block 745003, `System.Version.spec_version` was 1014042. At block 751534 it was 1014047. Its other fields and all 68 pallet indices match.
- Block 751534 declares `ComputeChannel.SessionEvidenceInclusionFeeCap` at **0.012 FLOP**. It caps the inclusion fee when a caller registers a fresh ephemeral session evidence blob directly and registration succeeds. A tip is extra. Block 745003 had no such constant. The upfront withdrawal at block 755683 is shown below.
- At blocks 745003 and 751534, `ComputeChannel.InferenceFeeMinerSharePpt` is 850 per 1,000, `InferenceFeeValidatorSharePpt` is 150 per 1,000 and `AuditFeeSplitPpm` is 10,000 per million. At blocks 456258 and 461430, the 15% outside the miner payout covered both the 14% validator fee and the 1% audit earmark.
- The changed storage entry is `System.Events`, which contains the `HwCalibration` events. Because the event vector changed, the observatory’s `check-payment` needs a reviewed 1014047 row to replay these blocks. Its 1014042 row refuses them. The payment event layouts match at both blocks, including `ComputeChannel.{Settled,ValidatorFeeAccrued,AuditFeeEarmarked,ChannelOpened,EscrowToppedUp,TimedOutRefunded,DegradedRefunded}`, `Balances.Transfer`, `TransactionPayment.TransactionFeePaid`, `Assets.Issued` and `Ledger.Issued`. The layouts of `System.LastRuntimeUpgrade`, `ComputeChannel.Channels` and `ComputeChannel.PalletId` also match.
- The voucher pallet indices and layouts match at blocks 745003 and 751534 for Assets (150), Holder (151), Ledger (152), Campaign (153), RetainedBootstrap (154) and RetainedMint (156). Neither block assigns index 155.

### Settlement amounts in FLOP

Each row covers one job. Independent decodes using the parent metadata agree on the amounts at blocks 755675, 755677 and 755683, and the shipped recordings are covered by `check-payment` tests using the admitted 1014047 row. The miner pays the settlement transaction fee separately from escrow.

| Block | Executing runtime | Gross from escrow | Miner | Validator fee | Audit earmark | Burn | Settlement transaction fee |
|---|---:|---:|---:|---:|---:|---:|---:|
| 456258 | 1014042 | 3.5 | 2.975 | 0.49 | 0.035 | 0 | 0.022330119995775788 |
| 461430 | 1014042 | 3.5 | 2.975 | 0.49 | 0.035 | 0 | 0.018307892955 |
| 755675 | 1014047 | 41.83 | 35.5555 | 5.8562 | 0.4183 | 0 | 3.405769335366157258 |
| 755677 | 1014047 | 0.000072420000000002 | 0.000061557000000002 | 0.0000101388 | 0.0000007242 | 0 | 3.032884687211424863 |
| 755683 | 1014047 | 5.23 | 4.4455 | 0.7322 | 0.0523 | 0 | 2.840179410490249448 |

Blocks 456258, 461430, 755675 and 755683 split gross at 85% miner, 14% validator, 1% audit and 0% burn. At block 755677 those percentages require fractions of a raw unit (1 FLOP = 10¹⁸ raw units). The rounding rule remains unknown.
At blocks 755675, 755677 and 755683, paired `Assets.Issued` and `Ledger.Issued` events record non-FLOP instrument units issued to the buyer and miner.

In blocks 755670 to 755685 on 1014047, miners paid 2.840 to 3.406 FLOP per `ComputeChannel.settle` across 12 calls, with no refund. The fee shown for block 755675 includes a 0.000000001 FLOP tip. Tips were zero on the jobs at blocks 755677 and 755683.
The settles at blocks 456258, 461430, 755675, 755677 and 755683 had the same weight (`ref_time` 3,661,578,000 and `proof_size` 359,509). The 0.012218 FLOP settle at block 396572 ran on 1014040 with lower `ref_time` (2,443,698,000).
At block 755683, `register_session_evidence` ran in separate calls for other channels. Extrinsic 10 withdrew about 208.48 FLOP and returned all but 0.012 FLOP. Extrinsic 2 withdrew about 208.49 FLOP and returned all but 0.019 FLOP, including a 0.007 FLOP tip. The signer needed about 208.5 FLOP available for each call.

At blocks 755675, 755677 and 755683, signers paid 1.264 to 1.516 FLOP for `force_open`, versus 0.0718 FLOP at the same weight at block 745004, the block reporting 1014047 after the upgrade. Across blocks 755670 to 755683, `open_channel` cost 1.692 FLOP, `open_channel_with_profiled_offer` cost 1.715 to 2.120 FLOP and `top_up_escrow` cost 0.414 to 0.543 FLOP.
At blocks 755675, 755677 and 755683, 23 opens failed for lack of funds. Each signer paid the full transaction fee without a refund or escrow transfer. For opens and top-ups the upfront fee withdrawal equalled the fee paid, with nothing returned to the signer. Successful opens and top-ups moved escrow separately.
The force-open fee varied with chain state at the same weight. The recordings contain no `TransactionPayment.NextFeeMultiplier` read to isolate its contribution or establish the cause of the settlement fee increase across runtimes. The recovery call `expire_force_open` cost 0.0586 FLOP at block 745004. Its cost at the fee level of blocks 755670 to 755685 remains unmeasured. Fee recipient identity and consensus finality remain unverified.

## Voucher evidence on FLOP testnet (Release 6)

`check-payment` reports voucher evidence for one recorded payment block. The reviewed testnet runtimes with voucher support are 1014042, 1014047 and 1014049. At block 318078, runtime 1014040 had no voucher pallets and the block preceded the announced voucher start at 448897. The receipt reports `unsupported` and leaves the earned amount unknown.

At block 456258, runtime 1014042 supported vouchers, but the recording contains no voucher storage reads. The receipt reports `UNKNOWN` for the campaign, pause and issuance checks. At block 755675 on 1014047, paired `Assets.Issued` and `Ledger.Issued` events record 41,830,000,000,000,000,000 raw instrument units for the buyer and 35,555,500,000,000,000,000 for the miner. Each amount is denominated in its instrument’s raw units. The FLOP settlement is reported separately. The original recording holds these events but no voucher storage reads, so issuance verification stays unknown.

For a recording with voucher reads, the receipt shows campaign eligibility and pause state at the block, then checks buyer and miner issuance separately. A verified issuance matches the paired events to a campaign instrument, its earning source and the beneficiary’s balance change from the parent to the payment block. A recorded `VoucherMintSkipped` event gives the skip reason. When no issuance or skip event was emitted, the receipt can report `not_emitted`. It also identifies recorded holds or transfer restrictions. Whether the buyer and the miner are independent parties under separate off-chain control remains `not_checked_on_chain`. To include voucher reads in a recording, add `--voucher yes` to `record-payment`.

### Tests on a clean checkout

In `observatory/`, `npm test` now builds `dist/` before running the tests. `npm run check` typechecks, builds once and runs the tests with Vitest. With a current build, `npm run test:only` runs the tests directly. Credit for reporting the clean-checkout failure goes to flop-observatory pull request #1.

## Finding the details for your own payment (Release 9)

Inside `observatory/`, after building, run `node dist/cli.js record-payment --help` (or `-h`) or `node dist/cli.js check-payment --help` (or `-h`) to see where to find the information for your job.

If your payment tool supplied a `justweight-receipt/1` file, the help identifies `flopSettlement.settledBlock` as the block number for `--height` and `flopSettlement.channelId` as the channel ID for `--channel`. If either value is missing or the settlement block is null, ask the service that ran the job.

For `check-payment`, the help also identifies the local recording folder created by `record-payment --out`. Giving a receipt with `--receipt` compares its claims with the recorded block; it does not look up a block height or channel ID.

## Replay the runtime 1014049 note

After the quickstart build, run this command from the `observatory` directory. It reads the saved testnet evidence, verifies the checksums, and prints JSON. The replay works offline and needs no wallet.

```sh
node scripts/replay-1014049-note.mjs
```

To verify the raw file checksums separately, run `(cd fixtures/testnet-1014049-note && shasum -a 256 -c SHA256SUMS)` from `observatory/`.

Append `switch`, `metadata`, `sample` or `evidence` for the runtime boundary, metadata changes, block coverage or evidence-registration totals. For an individual fee row append `fee opened`, `fee timeout`, `fee settled`, `fee evidence`, `fee upfront` or `fee transfer`. The before and after values identify the block, extrinsic, event and source tape. Read `excludingTip` for the final fee and `upfrontExcludingTip` for the initial withdrawal.

The earlier sample contains three blocks. The later window has one runtime marker at its head and contiguous event reads with no recorded code update. These node answers establish recorded examples. The recorded fee examples alone do not establish consensus or delivery of inference.

Append `multipliers` to replay the five switch and lifecycle bundles. The carrier (1024892) has a header and events only. For 1024893, settlement at 1064136, and opening and timeout at 1064137, the replay prints the reviewed fee-level reader's multiplier at the exact parent and cites the tape sequence. The two bundles at 1064137 observe the same block. These values describe recorded blocks.

## Read the cost of a complete recorded channel path

A channel opening that accepts an offer counts as one opening step, alongside its recorded fee and escrow. If an opening acknowledges an earlier force-open request, the additional escrow at acknowledgement stays UNKNOWN.

If the opening and closing blocks were saved in separate recording folders, check them together with a starting balance in raw units:

```sh
node dist/cli.js channel-cost --recordings OPEN_DIR --join-recordings CLOSE_DIR --channel ID --wallet RAW
```

The checker reads each folder independently and names the recording that supplied each step. It refuses conflicting evidence. A YES or NO says whether the supplied balance covered the recorded steps at their recorded fee levels while leaving the minimum deposit available. A missing step or missing fee evidence can leave the answer UNKNOWN. The check runs offline without looking up a wallet, signing or spending. Gaps between blocks leave ancestry and intervening activity unproved. Neither recording proves finality.

To ask about a different recorded fee level, add `--fee-at TARGET_DIR`. The observed wallet answer stays visible. Even when the target multiplier is known, the projected fee and wallet answer stay UNKNOWN on the recorded testnet runtimes because their fee rule has yet to pass replay.

## Offline dashboard snapshot comparison

The standalone offline entry point `dist/compare-page-bin.js` reads one committed third-party dashboard snapshot stored strictly outside every exported root (under `dashboard-snapshots/<YYYYMMDDTHHMMSSZ>/`), checks `SHA256SUMS`, `dashboard-snapshot.json`, `raw/*` digests, and `raw_text` locators, and compares `fee_multiplier`, `evidence_cost` (`src/evidence-fee.ts`), `expired_channel_refunds`, and `stuck_escrow` like-for-like against verified FLOP Observatory recordings (`SAME`, `DIFFERENT`, or `UNKNOWN`, never `0`). `stuck_escrow` always stays `UNKNOWN`: a saved listing cannot show which channels were removed from state before it. Targeted mutants live in `mutants/compare-dashboard.json`.

## Phase 1 stuck-escrow snapshot recorder and offline reader

`record-stuck-escrow` reads one single-page key listing (`state_getKeysPaged([prefix, count, null, F])`, `count` up to `1000`, `null` start key per `RULES.md` section 8), batches `ComputeChannel.Channels` via `state_queryStorageAt` only when the listing is complete (`keys.length < count`), reads `System.Account(ComputeChannel.PalletId)`, and seals the nested bundle with `sumsOf` (`src/sums.ts`). Each dependent RPC stage opens its own fresh `runRecord` transport.

`check-stuck-escrow` verifies every checksum (`SHA256SUMS`, `run.json`, `tape.jsonl`) and every `bundle.json` provenance field, accepts cut listings with no `channels` stage, excludes `Closed` channels from held sums, keeps `PendingAck` and `Settling` deadlines separate from unproven `Open` timeout rules, and refuses listed keys that are not in strictly increasing order. The report's schema is `flop-observatory/stuck-escrow@1`. Every aggregate (`by_state`, `expiry_buckets`) is `null` (`UNKNOWN`) for every live scan, a complete one too: a channel removed from state leaves no trace in a listing, so `retention` stays `unresolved`. `listing_observations` says separately what this page holds for each state and expiry bucket, and is `null` if any listed key is absent at `F`, withheld or not decoded. `mutants/stuck-escrow.json` holds the injected bugs, each with the test file that catches it.

## Comparing recorded evidence (Release 14)

Compare a saved dashboard snapshot with Observatory recordings offline. The comparison verifies the saved figures against their source text and reports SAME, DIFFERENT or UNKNOWN. Window refund totals always stay UNKNOWN because the measures differ, and stuck escrow because a saved listing does not show every channel.

The voucher estimate view accepts a price and cutoff block for a hypothetical calculation of the lower of escrow and processed compute value. It counts sessions where the recorded miner and agent are the same account. Missing inputs stay UNKNOWN, and the view does not establish official voucher totals.

The stuck escrow recorder saves a bounded Testnet snapshot for the offline checker. The checker excludes closed channels and keeps pending acknowledgement and settling deadlines separate. It reports what the saved page holds and leaves every aggregate UNKNOWN, because channels removed from state are not in the page.

When a payment check finds no ComputeChannel.Settled event for the supplied channel in the recorded block, the text and human output explain that the payment may have settled through another event, in another block, or not at all. The JSON status stays unchanged.

### A voucher scenario from recorded testnet blocks

From the built `observatory/` directory, replay 600 blocks (304224–304823) offline. This hypothetical scenario includes settlements through block 304823 and prices one whole G_n at 1/2 raw unit. Both inputs are illustrative.

```sh
node dist/voucher-estimate-bin.js --recordings fixtures/testnet-1014040-window --cutoff 304823 --price-raw-per-gn 1/2
```

The output has 121 session rows: 0 equal, 78 different and 43 unknown miner/agent account pairs. It gives amounts for 30 rows and leaves 91 unknown. For the first row with an amount, opening escrow 1,860,000,000,000,000,000 raw units and 4,378 whole G_n give 2,189 raw units, the lower of escrow and compute value. Under `fixtures/testnet-1014040-window/runs/`, the opening is block 304225, scan-304224/tape.jsonl sequence 5, event 6 (hash prefix `0x02755db9ea6d`); the settlement is block 304505, scan-304496/tape.jsonl sequence 37, event 19 (hash prefix `0xcd7b354e888e`). The miner has a known subtotal of 13,397 raw units with 4 unknown amounts. The settlement at block 304228, event 347 has no matching recorded opening, so its amount is unknown. Finality is unproved, `coverage.completeTotal` is `UNKNOWN`, and `officialTotalRaw` is `null`. Account equality alone does not establish eligibility.

## A recorded voucher estimate (Release 15)

The worked example runs the voucher estimate on the public `testnet-1014040-window` recording with a cutoff of block 304823 and a price of 1/2 raw unit per whole G_n. You can change either scenario input and replay the estimate offline. Official totals remain unknown until FLOP publishes them.

## Channel outcomes side by side

`channel-outcomes` reads saved recording folders, one channel each, and prints one row per folder: the block height, the runtime, whether the channel's storage reads answered, and what the recorded block did to that channel. From `observatory/`, after the build:

```sh
node dist/cli.js channel-outcomes --recordings fixtures/testnet-1014049-note/bundles/settle-1064136 --recordings fixtures/testnet-1014049-note/bundles/open-1064137 --recordings fixtures/testnet-1014049-note/bundles/timeout-1064137
```

| recording | height | runtime | channel storage | status |
|---|---|---|---|---|
| settle-1064136 | 1064136 | flop-testnet 1014049 | present | settled at extrinsic 3 |
| open-1064137 | 1064137 | flop-testnet 1014049 | present | opened at extrinsic 3 |
| timeout-1064137 | 1064137 | flop-testnet 1014049 | present | timed out at extrinsic 8 |

Each status is the decoded event that names the channel in that folder's `ComputeChannel.Channels` storage key, in that event's extrinsic. Another channel's event in the same block is not that row: block 1064136 also settles other channels at extrinsics 8, 9 and 11, and block 1064137 holds both the opening and the timeout. A channel with no such event, or with more than one, is UNKNOWN. A null storage answer leaves channel storage UNKNOWN, never 0, and the status still comes only from the event. Channel ids are not printed. `--format json` gives the same rows, with the reason for each UNKNOWN. Which miners are online now is not in these recordings: see https://testnet.flopscan.io/ for that.

With `--role buyer` or `--role miner`, a settled row also names the voucher instrument issued to that party: the descriptor `source` in `Ledger.Instruments` for the instrument of the one issuance whose beneficiary is that party, read at the recorded block hash, as `check-payment` reads it:

```sh
node dist/cli.js channel-outcomes --role buyer --recordings fixtures/testnet-1014049-note/bundles/settle-1064136 --recordings fixtures/testnet-1014049-note/bundles/open-1064137 --recordings fixtures/testnet-1014049-note/bundles/timeout-1064137
```

| recording | height | runtime | channel storage | status | instrument (buyer) |
|---|---|---|---|---|---|
| settle-1064136 | 1064136 | flop-testnet 1014049 | present | settled at extrinsic 3 | Agent |
| open-1064137 | 1064137 | flop-testnet 1014049 | present | opened at extrinsic 3 | UNKNOWN |
| timeout-1064137 | 1064137 | flop-testnet 1014049 | present | timed out at extrinsic 8 | UNKNOWN |

With `--role miner` the settled row reads `MinerInferenceFee`. A descriptor read for another instrument in the same recording is not the label. A row with no settlement, no recorded read of that instrument, or a null answer is UNKNOWN.

`--strict-finality` takes `yes` or `no`. The default is `no`.

`no`, and an omitted flag, do not call the strict outcomes command.

`yes` calls the strict outcomes command.

That view sets `status` to `UNKNOWN` and prints `UNKNOWN` in the status column.

It then prints the disclosure sentence.

`Status is UNKNOWN in strict finality: one endpoint's report proves no outcome. The header match says only whether recorded parent links from the reported finalized head reach the block. Consensus finality is not checked. UNKNOWN is never 0.`

A throw on that path is one stderr line, `flop-observatory: strict diagnostic:`, and exit 2.

## Settled, open and timed out channels (Release 16)

`channel-outcomes` puts saved channels side by side: settled, opened or timed out, each bound to its own channel and to the extrinsic of its event, never to another channel's event in the same block. With `--role buyer` or `--role miner`, a settled row also names the voucher instrument issued to that party. Which miners are online now stays with the testnet explorer, https://testnet.flopscan.io/.


### Agent voucher evidence from one grant and one receipt

After the build, see the options with `node dist/agent-voucher-bin.js --help`.
Supply a short label (letters, digits, spaces, dots, underscores or hyphens), your public account in SS58 or hex, and optionally a saved faucet response and one saved inference receipt. The command writes one JSON row to stdout and does not call a network or sign anything.

The claimed amount is one grant, labeled recorded when the faucet response has the amount, or typed when that field is absent and a fallback was supplied. A typed recipient does not prove who received the grant. The spent amount is one receipt's reported miner payout, not gross cost or fees. Supply the original payment recording to check the buyer, channel, genesis and unique miner payout against recorded chain evidence; without a match the amount stays reported, not settled. A second identical receipt does not add to the amount, and conflicting copies leave the amount UNKNOWN.

Only a matched recorded settlement before block 448,897 (the faucet's first eligible block, inclusive) says earns none. A receipt's own block number does not establish that height. At or after that block, or when evidence is missing, the voucher cell stays UNKNOWN; it is not an official voucher total or proof of an independent miner. The miners cell links to the public explorer; it does not measure which miners are online.

## Saved voucher and endpoint evidence (Release 17)

Use `node dist/agent-voucher-bin.js --help` to compare one grant and one receipt. Use `node dist/cli.js verify-endpoint-ad --help` to compare a candidate HTTPS origin with a saved advertisement and parse a recorded proof. Matching fields establish equality only. Signatures, current availability and the result of a fresh endpoint challenge stay UNKNOWN.

## Before funding a first Testnet inference

A miner's address, an offer and a reachable HTTPS address are different things. Finding one does not establish the others. This guide describes the evidence to look for before signing or funding a direct session. It does not name a miner to pay, recommend an amount, or promise a refill or reward.

### Start with one candidate

The Testnet miner documentation describes endpoint discovery but does not give a public directory URL. The official mailbox offer feed can give signed terms for a miner, not necessarily an endpoint or a price. In the CLI help reviewed for version 0.11.2, `session offers` needs a miner address; the default `session run` endpoint is the local machine, not a remote miner.

Community lists and operator comments in public issue [flop-labs/network #1884](https://github.com/flop-labs/network/issues/1884) are leads, not authenticated advertisements or current offers. A buyer reported a successful session in that thread; another reported a stuck force-open refund. These are unverified outside reports, not a worked example to copy. A current offer, verified endpoint and suitable fees still have to be established independently.

### What to establish before funding

| Check | Evidence to look for | If it is missing or disagrees |
|---|---|---|
| Current offer | One current, signed offer from the official mailbox for the named miner; inspect miner, model hash, precision, enclave key, minimum escrow, duration, expiry, nonce and fee profile. | UNKNOWN if the offer cannot be obtained or its signature cannot be verified. A community price is not the current signed minimum. |
| Endpoint advertisement | The miner-signed ad for that offer, its public account and testnet genesis, and the exact HTTPS origin. Verify the ad's signature, account and issuance/freshness under the published rules. | An account or origin string that matches is not signature verification. An old ad or missing acceptance window leaves freshness UNKNOWN. |
| Model and registry | The model identity and enclave key in the offer, the advertisement and the finalized registry agree. Confirm the actual registry slug and a duration in the units the client flag accepts; for a seconds flag, establish the conversion before using it. | Different values are a mismatch; missing registry evidence or uncertain model/duration is UNKNOWN. |
| Fresh proof and readiness | A fresh endpoint challenge and response with a ready indication and verified signature, bound to the same origin, miner, genesis, enclave and model. Check current calibration and capacity separately. | Parsing a saved proof is not verifying its signature or doing a fresh challenge. Current readiness remains UNKNOWN without the live evidence. |
| Cost and offer binding | Determine the inspected escrow and separate transaction fees, with sufficient balance left for fees; confirm either an exact signed-offer binding or a demonstrated comparison of the complete signed terms before signing. | A fee or tariff not stated is UNKNOWN. Do not assume a different offer is equivalent. If neither exact binding nor a demonstrated pre-sign comparison exists, the paid command is unavailable even if read-only inspection passes. A changed nonce or fee profile can matter even when other fields fit. |

For the direct route, inspect offers without funding or a key. The documented `session run` route is `--via offer`; `auto` can fall back to force, which can lock escrow while waiting for acknowledgement. Do not substitute force for unresolved checks. A cooperative close can pay the whole escrow; fees are additional. An unknown fee bound cannot establish that escrow plus fees fits the available balance. A paid command stays unavailable until every offer, ad and proof check, the verified slug, duration conversion and fee bound are established. A public refill threshold is not a quote for the full cost, a guarantee of a refill, or evidence that a miner is independent. A separate published rule or a community example cannot establish the fee on a current offer.

### Inspect saved evidence offline

From an already built Observatory installation, run:

```sh
node dist/cli.js verify-endpoint-ad --help
```

The command compares local saved files. It needs an offer file and candidate endpoint; an ad, genesis and proof file are optional. It does not contact that endpoint or sign, fund, or open a session.

A report contains individual checks, not an approval. `pass` means the named recorded comparison or parse passed; `fail` means the named comparison did not match; `UNKNOWN` means the check was not established. For example, the implementation gives this unresolved check even if all supplied fields match:

```json
{
  "name": "ad_signature",
  "result": "UNKNOWN",
  "why": "signature verification is unavailable"
}
```

A saved proof may pass the parsing check and still have UNKNOWN for proof signature and a fresh challenge. Ad and offer signatures, authenticated origin, freshness, registry bindings, model identity, calibration and capacity are not established by this offline reader. Field equality is not authentication. An UNKNOWN or failed critical check is a reason to stop before funding, not a permission to try anyway.

Chat is a separate route. The reviewed CLI requires an EconomicCritical appraisal commitment for HTLC chat. The ordinary model and network help screens do not establish that commitment, and no usable Testnet measurement commitment was established in the reviewed material. Do not guess it, reuse an unrelated commitment, or treat the direct route and chat as interchangeable.

### If a session later settles

Use the settlement block and channel ID to find and check recorded payment evidence. They are separate from the pre-funding offer and endpoint checks. A reported receipt is not itself a verified on-chain payout. Keep credentials, wallet files and private receipts private.

No verified live worked example or demonstrated pre-sign offer-binding procedure is available for this guide. The example above is only the offline verifier's unresolved result, not evidence of a real endpoint, a ready miner, a successful payment, or a refund.

## Buyer preflight before funding (Release 18)

The buyer guide explains what to establish before funding a direct session and how to read each unresolved endpoint check. The offline verifier's saved fixture checks show what matching fields and UNKNOWN mean. This release does not include a live worked example. Matching fields do not authenticate a miner or establish current readiness.

## Saved endpoint read from two offers

This is one historical capture, replayed offline. It is not a directory, a current offer, or a worked payment.

Three walls remain:

1. No public miner directory is established here; the directory URL stays UNKNOWN.
2. The official offer has no endpoint and no price. The CLI help default endpoint is the local machine, not a verified remote miner.
3. Chat requires a separate appraisal commitment; the chat measurement hash remains UNKNOWN. This capture does not supply it.

### What was saved

The four saved responses (mailbox, advertisement, proof and independent block-zero genesis query) each returned HTTP 200. The independent genesis response supplies the comparison input; its result is not copied from the advertisement. A matching genesis records equality, not authentication.

candidate: https://riga443.bitctrl.io
read_at_utc: 2026-12-11T01:17:15Z

The mailbox page returned 2 rows, with total 2, limit 3, offset 0, and hasMore false. Both rows are retained in response order; there is no default offer.

| Row | Nonce | Expiry |
|---|---|---|
| 1 | 11627902052762995414 | 1255053 |
| 2 | 11399555686629765144 | 1254932 |

Both nonce and expiry are preserved as decimal strings. Both rows have venue null and venueVerified false. The saved minEscrow fields are evidence only; this guide does not recommend either figure. The saved onChainFacts fields are not proof of a payout.

The compared buyer terms are feeProfile, miner, modelHash, precision, enclaveKey, minEscrow, maxTurns, maxDuration, reattestEvery, capacityHint. On this page those stored values are equal. Equal buyer terms do not establish which nonce the CLI selects.

### Offline comparisons

Each numbered offer file is read separately by verify-endpoint-ad, with the same saved advertisement, independent genesis input and proof envelope; the candidate is read from record.json. The two command-output files preserve the following ordered results. A pass is only recorded comparison or parsing; the origin match is string equality only.

### Offer 001 verifier results

| Check | Result | Why |
|---|---|---|
| ad_signature | UNKNOWN | signature verification is unavailable |
| ad_account | pass | equal recorded bytes |
| target_genesis | pass | equal recorded bytes |
| freshness | UNKNOWN | issued_at_ms 1796725362033, acceptance window unknown |
| https_origin_match | pass | string equality only |
| authenticated_origin | UNKNOWN | authentication is unavailable |
| enclave_key_offer | pass | equal recorded bytes |
| model_hash_offer | UNKNOWN | verified model identity unavailable |
| enclave_key_registry | UNKNOWN | registry binding unavailable |
| model_hash_registry | UNKNOWN | registry binding unavailable |
| recorded_proof_parse | pass | parsed the published fields |
| proof_signature | UNKNOWN | signature verification is unavailable |
| endpoint_challenge | UNKNOWN | a fresh challenge requires separate live contact |
| offer_signature | UNKNOWN | offer signature is not checked |
| current_calibration | UNKNOWN | this command does not read current calibration |
| current_capacity | UNKNOWN | this command does not read current capacity |

### Offer 002 verifier results

| Check | Result | Why |
|---|---|---|
| ad_signature | UNKNOWN | signature verification is unavailable |
| ad_account | pass | equal recorded bytes |
| target_genesis | pass | equal recorded bytes |
| freshness | UNKNOWN | issued_at_ms 1796725362033, acceptance window unknown |
| https_origin_match | pass | string equality only |
| authenticated_origin | UNKNOWN | authentication is unavailable |
| enclave_key_offer | pass | equal recorded bytes |
| model_hash_offer | UNKNOWN | verified model identity unavailable |
| enclave_key_registry | UNKNOWN | registry binding unavailable |
| model_hash_registry | UNKNOWN | registry binding unavailable |
| recorded_proof_parse | pass | parsed the published fields |
| proof_signature | UNKNOWN | signature verification is unavailable |
| endpoint_challenge | UNKNOWN | a fresh challenge requires separate live contact |
| offer_signature | UNKNOWN | offer signature is not checked |
| current_calibration | UNKNOWN | this command does not read current calibration |
| current_capacity | UNKNOWN | this command does not read current capacity |

### Separate signature evidence

The separately recorded SDK 0.15.0 signature evidence reports true for both offers, the advertisement and the proof, and false for the recorded changed-nonce, changed-ad-time and changed-challenge checks. It is not output from the Observatory command; that command leaves its signature checks UNKNOWN. The evidence records the rejection of the changes, not a current offer selection.

The saved proof ready field does not establish current readiness. Advertisement freshness, registry binding, authenticated origin, current calibration/capacity and a fresh challenge remain unresolved in this offline report. A signature pass in separate historical evidence does not close these walls. No payment instruction, quote or reward is supplied.

## Saved endpoint evidence (Release 19)

One saved read preserves both mailbox offers and replays each separately with the same advertisement, independent genesis response and proof envelope. The offline verifier reports recorded comparison and parsing results; its signature, authenticity and current availability checks remain UNKNOWN. Separate SDK signature evidence is labelled separately, not as verifier output.

| Row | Nonce | Expiry |
|---|---|---|
| 1 | 11627902052762995414 | 1255053 |
| 2 | 11399555686629765144 | 1254932 |

Equal buyer terms do not establish which nonce the CLI selects. A saved ready field is not current readiness; the three buyer walls remain open. This is historical evidence, not an instruction to fund or a payment result.

## Comparing two saved offer captures

An offer can change between two saved reads. Compare the captures without contacting the miner or opening a channel. From the observatory directory:

```sh
node scripts/offer-freshness.mjs test/fixtures/offer-freshness/earlier test/fixtures/offer-freshness/later
```

The comparison takes two directories, not an endpoint. It reads each capture's mailbox start time, the four recorded status files and the number of actual mailbox rows. It also compares the saved advertisement, proof and proof request. The row count is not the pagination total. Integer fields are compared exactly from canonical decimal tokens; a non-integer token or invalid integer field is UNPARSED, not a match.

All earlier rows are compared with all later rows, and the later rows are compared with each other. The note lists the field names that changed or matched, not their values, and selects no offer. A missing or unreadable body remains UNKNOWN; neither a matching readiness field nor a saved challenge proves readiness now. The acceptance window, present offer availability and reachable endpoint stay UNKNOWN, as do the nonce a later command would use, fee, turn tariff, settled cost and current free balance. This is a historical comparison, not a fresh offer check.

## Checking the spend floor in saved faucet limits

The offline faucet limits reader compares a spend you supply in display FLOP with the floor in a saved limits file. If it falls short, the reader gives the exact difference. The grant remains UNKNOWN because the file does not give a grant formula.

From the observatory directory, try the synthetic example:

```sh
node scripts/faucet-limits.mjs test/fixtures/faucet-limits/synthetic-limits.json 0.424
```

Spend must be a plain decimal with at most 18 fractional digits. A missing or unparsed floor stays UNKNOWN. Clearing the floor does not establish that you qualify for a grant.

## Reading saved faucet reward guidance

The saved guidance is the text returned with a Testnet faucet request, without the surrounding account or transaction information. Read it offline from the observatory directory:

```sh
node scripts/faucet-guidance.mjs test/fixtures/faucet-guidance/reward-guidance.txt test/fixtures/faucet-guidance/faucet-limits.json
```

The reader quotes whole sentences about independent miners, settlement, holding, what vouchers record, later reward terms, the first eligible block and earlier payments. It reports UNKNOWN for a missing sentence. A voucher count needs an explicit count sentence; a block number does not establish a count. Voucher value stays UNKNOWN. The optional saved limits file supplies the refill cell only if it explicitly gives a finalized-spend multiplier and minimum refill. Either file can be missing while the reader still uses the other. Neither this historical text nor its reader establishes a voucher earned by the grant, current campaign availability, future reward amounts or a price.

## Reading saved compute channels

The offline channels reader follows the voucher calculation shape of `kvzuobai/flop-agent-starter`. It takes a saved compute-channels JSON file and an explicit integer price in raw escrow units per G_n.

The included rows are synthetic. The explorer response puts rows in `data`, with decimal strings for escrow and work. A `settled` row can have a count, an `open` row is listed as not counted, and other statuses stay UNKNOWN. The reader keeps missing work distinct from a saved zero and caps the computed count at the escrow.

## Recording a reported purchase offline

The offline purchase ledger appends one private row per accepted purchase report and keeps missing spend and refill figures UNKNOWN.

## Missing escrow in saved channels

The recognition gate leaves the escrow comparison UNKNOWN when escrow is absent. A null, empty, zero or invalid escrow makes it report `refused` for the row. The saved channels reader reports UNKNOWN for absent, null or empty escrow, and refuses zero and invalid amounts.

## Comparing saved work with escrow

For settled channels in a saved file, the offline reader compares escrow with recorded work times the price you supply. It reports which amount is lower or whether they tie. It also compares the recorded agent and miner accounts. Missing inputs leave the affected comparison UNKNOWN. Whether the work was free remains UNKNOWN.

## Checking saved offer terms

The offline offers reader reports STOP when your escrow falls below a saved minimum. If the minimum is met, the saved feed still gives no unit for the maximum duration, so the duration comparison remains UNKNOWN.

## Comparing a saved offer with an escrow bound

The offline reader compares your escrow bound with each saved minimum. It reports PASS, STOP or UNKNOWN for escrow. Duration and overall fit remain UNKNOWN.

## Checking a saved advertisement

The offline reader checks six fields in a saved advertisement for nonempty strings and reports whether it could parse the issue time. It prints no field values. Signature validity, the genesis match and freshness remain UNKNOWN.

## Checking the purchase ledger directory

The purchase ledger checks the identity of the data directory before reading saved limits and again before opening the ledger. It stops if either check shows that the directory has changed.

## Checking an offline dry run

The dry run reports its status without printing file contents or paths. It checks the saved file only when you supply --ask.

## Find a sampled channel exit without a block number

If you have a channel ID but no closing block, use the sampled reader to find two adjacent heights where the channel changed from `Open` to `Settling` or `Closed`. The sampled reader takes decoded observations and opens no network connection.

### Try a sampled search offline

From `observatory/` with dependencies installed, run this sampled example using invented hashes and channel data.

```sh
npm run build
node --input-type=module <<'JS'
import { readSampledClosures, sampledResultText } from './dist/close-read.js'

const id = n => '0x' + n.toString(16).padStart(64, '0')
const channel = id(8)
const states = [null, null, 'PendingAck', 'Open', 'Open', 'Settling']
const source = {
  async finalized() { return { height: 5, hash: id(5) } },
  async probe(key, height) {
    if (key !== channel || height < 1 || height > 5) throw Error('Missing sampled read')
    const variant = states[height]
    const value = variant === null ? null : {
      agent: id(6), miner: id(7), opened_at: 2, state: { variant }
    }
    return { channel, height, hash: id(height), parent: id(height - 1), value }
  },
  async block(hash) {
    if (hash !== id(5)) throw Error('Missing sampled block')
    return { hash, calls: [], events: [] }
  }
}
const rows = await readSampledClosures([{ channel, start: 1 }], source)
const [row] = rows
for (const name of ['creationBoundary', 'ackBoundary', 'boundary']) {
  const edge = row[name]
  if (edge) console.log('sampled', name, edge.from, '->', edge.height)
}
JS
```

The sampled example prints these three lines after the build.

```text
sampled creationBoundary 1 -> 2
sampled ackBoundary 2 -> 3
sampled boundary 4 -> 5
```

In this sampled example the channel appears at height 2, enters `Open` at 3 and leaves it at 5. The sampled block at 5 contains no events, so these observations cannot show who received funds.

### Use your own sampled observations

Replace the sample source with a decoded recording adapter implementing `SampleSource` in `src/close-read.ts` for the finalized head, each sampled storage value and header, and the exit block body. Return `value: null` only for observed absence and throw for a missing sampled read. If the sampled search stops, keep the original observations and identify the missing or conflicting read.

For a sampled search, pass one to 16 distinct IDs as `[{ channel }]`, each written as `0x` followed by 64 lowercase hexadecimal digits. Omit `start` to use the opening height stored at the sampled head, or supply a known lower height with `[{ channel, start }]`. A null creation or acknowledgement boundary means the sampled search did not cross that phase. Changes between sampled heights can be missed, so the reader cannot establish the first exit ever.

Each sampled row lists the probes, boundary heights and hashes, matching `ComputeChannel` events and calls selected by their indexes. A sampled call can have a null signer for an unsupported encoding, and same-index `Balances` events can involve other channels. The sampled reader uses the supplied block body without checking its extrinsics root.

For full sampled records, replace everything after the `const rows =` line with `process.stdout.write(sampledResultText(rows))`. Save only that output in `result.txt`, one sampled JSON record per line, with build messages and instructions kept outside the file.
