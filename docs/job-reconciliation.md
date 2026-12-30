# Which jobs finished

This command reads one file you saved about payments in FLOP compute channels and says what that file shows for each job.
It uses no network, key or signature, and sends no payment.
It believes the file: `finality` and `origin` are words anyone can write there, and no blockchain is checked.

## Check one saved file

From `observatory/`, after `npm ci` and then `npm run build`:

```sh
cat > saved.json <<'END'
{"v":"job-reconciliation/1","jobs":[{"id":"order-1","origin":"observed","finality":"fixture_trusted","events":[
 {"now":"10","receipts":[],
  "channel":{"id":"0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","state":"Open","expiry":"100","escrow":"50"}},
 {"now":"101","receipts":[{"name":"ComputeChannel.TimedOutRefunded","channelId":"0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","amount":"50"}],
  "channel":{"id":"0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","state":"Closed","expiry":"100","escrow":"50"}}]}]}
END
node scripts/reconcile-jobs.mjs --file saved.json
```

For `order-1` the report says `"finished": true`, `"paidTo": "buyer"` and `"paidRaw": "50"`.

- A file has at most 64 jobs, and a job at most 64 events. A version 1 file has at most 65,536 bytes, a version 3 file 4,194,304.
- `id` is your name for the job. A repeated id, in any letter case, refuses the file.
- `origin` is `observed` (you saved what a node reported) or `asserted` (someone only says so).
- `finality` may be left out. `fixture_trusted` means "treat these blocks as final". It is your own word, also for a real payment: write it only if you accept these blocks as final. `RPC_REPORTED` means one node reported them, which is not enough.
- An event is the channel as seen at one block: `now` is the block height, `expiry` the last block before a refund is possible, `escrow` the deposit in raw units. Write each number as a string of digits without leading zeros. A height is below 4294967296 (2^32), an amount below 2^128. A number in any other form makes its event unreadable (row 4 below).
- A channel id, in `channel` and in a receipt, is `0x` and 64 lowercase hex digits. In a version 3 file 64 zeros are not a channel id. An id in any other form makes its event unreadable (row 4 below).
- 1 FLOP is 1000000000000000000 raw units, a 1 followed by 18 zeros. Every number in `escrow`, `amount` and `paidRaw` is in whole raw units, with no decimal point: 3.5 FLOP is `"3500000000000000000"`. The `50` in the examples is 50 raw units, not 50 FLOP.
- `receipts` holds the receipt saved at that block, if any: `ComputeChannel.Settled` (the job was settled and the miner paid, less fees) or `ComputeChannel.TimedOutRefunded` (the buyer got the deposit back). Its `amount` must equal the deposit, as explained below.

A refused file prints no report and exits 2. `reconcile-jobs: schema` means the file is missing, is not JSON, or has a missing, extra or wrong field. In a version 3 file it also means a field given twice in one object, or a byte order mark at the start. In a version 1 file the last of two equal fields counts, with no warning. `Refused: saved JSON file rejected by bounded loader.` means it is too large, for example, or not a plain file.

The file above is version 1. If you know what the miner, the fees and the burn each took, a version 3 file can say so: see [Say how a settlement was split](#say-how-a-settlement-was-split).

## What `amount` means

This section is about version 1 files. In a `Settled` receipt, `amount` is everything the settlement took from the deposit, so it equals the deposit. It is not what the miner received. The validator fee, the audit fee and any burn come out of it, and the miner receives the rest.

A real job on the test network, settled in block 456258:

| | FLOP | Raw units |
|---|---|---|
| Deposit (`escrow`), and so the receipt's `amount` | 3.5 | 3500000000000000000 |
| Validator fee | 0.49 | 490000000000000000 |
| Audit fee | 0.035 | 35000000000000000 |
| Burn | 0 | 0 |
| The miner received | 2.975 | 2975000000000000000 |

- Write `"3500000000000000000"` as `amount`. A receipt that carries only what the miner received, 2975000000000000000, is held as a conflict (row 3 below).
- The network's own `ComputeChannel.Settled` event names the miner's part, `miner_paid`. Do not copy that number into `amount`.
- On a finished row of a version 1 file, `paidRaw` repeats `amount`. When `paidTo` is `miner`, it is still the whole 3.5 FLOP and not the miner's 2.975.

From a version 1 file this command never shows what the miner received. `check-payment` reads it from a recording of the block, so you need not know it before:

```sh
node dist/cli.js check-payment --recording fixtures/payment-456258-with-channel --channel 0xb9cf90c5cbe33c93aa50e8d97bb270efb78a38e130cfa8ff4095f572aea7f6ba --format human
```

`Miner payout (raw)` is what the miner received, and `Gross settlement (raw)` is the whole amount. To record your own block, see [Check your own job](../README.md#check-your-own-job).

If you already expect a payout, add `--amount 2.975` to compare it with the recording. It is optional: without it, the two lines that compare say `UNKNOWN (no --amount given)`. It is not the `amount` of a receipt:

| | What it is | Unit | In this job |
|---|---|---|---|
| `amount` in the saved file | The whole deposit | Raw units | `"3500000000000000000"` |
| `--amount` of `check-payment` | What you expect the miner received | Decimal FLOP | `2.975` |

## Say how a settlement was split

In a version 3 file a `Settled` receipt has the four parts of the settlement in place of `amount`. This example has the parts of the real job above. The channel and the blocks are made up:

```sh
cat > split.json <<'END'
{"v":"job-reconciliation/3","jobs":[{"id":"order-2","origin":"observed","finality":"fixture_trusted","events":[
 {"now":"20","receipts":[{"name":"ComputeChannel.Settled","channelId":"0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
   "minerPaid":"2975000000000000000","validatorFee":"490000000000000000","auditFee":"35000000000000000","burned":"0"}],
  "channel":{"id":"0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","state":"Closed","expiry":"100","escrow":"3500000000000000000"}}]}]}
END
node scripts/reconcile-jobs.mjs --file split.json
```

For `order-2` the report says `"paidTo": "miner"` and `"paidRaw": "2975000000000000000"`: here `paidRaw` is what the miner received. Each row has two more fields. `grossSettledRaw` is everything the settlement took, 3500000000000000000. `feesRaw` has the other three parts as `validator`, `audit` and `burned`.

- The four parts must add up to `escrow`, or the job is held as a conflict (row 3 below). Write `"0"` for a part that took nothing: with a part left out the event is unreadable (row 4). The transaction fee is not one of the parts.
- A `ComputeChannel.TimedOutRefunded` receipt has `refunded` in place of `amount`. It must equal `escrow`.
- Changing only `v` is not enough: an event with an `amount` is unreadable in a version 3 file, and an event with the parts is unreadable in a version 1 file.
- No command here writes this file. For the job in block 456258, add `--fee-split testnet-1014042` to the `check-payment` command above: the line `Fee split` shows the parts as `miner`, `validator`, `audit` and `burn`.

The jobs, ids, `origin`, `finality` and number limits are as in version 1. This is what version 3 answers differently. The row numbers are those of the table in the next section:

| What the saved events show | What the answer says | Why |
|---|---|---|
| `Settled`, `minerPaid` more than 0, `finality` is `fixture_trusted` | Row 7, and `paidRaw` is `minerPaid`. That is less than the whole amount if there were fees or a burn, and equal to it if the other three parts are 0 | Your file says the miner received it. No chain was checked |
| The same, but `minerPaid` is 0 and another part is not | `finished` false, `paidTo` null, `paidRaw` `"0"`, `hold` and `checkReason` `zero-miner-paid`, `needsChecking` true | Fees or a burn were taken, and the miner received nothing |
| The same, but all four parts are 0 | Row 7, and `paidRaw` is `"0"` | The deposit was 0 |
| A settlement first seen on a closed view after an open one, at or before `expiry` | No conflict. In version 1 it is row 3 | Version 3 does not need a view that shows the receipt while the channel was open |
| Any settlement after `expiry`, also on a closed view | Row 3. In version 1 it is row 3 on an open view, and on a closed view when only open views without a receipt came before it. A version 1 settlement first saved on a closed channel after `expiry`, with no event before it, is no conflict: row 7, or row 6 if `finality` is not `fixture_trusted` | In version 3 a settlement must be at or before `expiry` |

In rows 1 to 5 and 8 of a version 3 report `grossSettledRaw` and `feesRaw` are null. In row 6 they are `UNKNOWN`.

**A file edited by hand can always lie.** The command checks that the parts add up, not that they are true. Write the whole deposit as `minerPaid` and `"0"` for the rest, and the report says that the miner received all of it.

## What the answer means

The first row that fits decides. In rows 1 to 6 `needsChecking` is true: do not pay again on that answer. The table and the lists hold for both versions. Where the versions differ, the line says so.

| # | What the saved events show | What the answer says | Why |
|---|---|---|---|
| 1 | The job is `asserted` | `finished` false, `checkReason` `asserted` | Only a claim. The events are not read |
| 2 | No events | `finished` false, `checkReason` `missing` | Nothing to judge |
| 3 | Events in conflict (listed below) | `finished` false, `hold` and `checkReason` `reconcile` | They do not fit together. Later events do not repair it |
| 4 | A closed view without a receipt, and no receipt at a lower block; or an unreadable event; or open after its expiry | `finished` false, `hold` and `checkReason` the first of `closed-no-receipt`, `unreadable`, `expired-open` | The end is not shown. Only a later refund that fits lifts `expired-open` |
| 5 | No receipt, channel still open | `finished` false, `checkReason` `open-view` | No end is saved |
| 6 | Receipts agree, `finality` is not `fixture_trusted` | `finished`, `paidTo`, `paidRaw` and `terminal` `UNKNOWN`, `checkReason` `finality` | Nothing in the file says the block is final |
| 7 | `Settled` receipts agree, `finality` is `fixture_trusted`. Not in version 3 when only fees or a burn took money: that is `zero-miner-paid` above | `finished` true, `paidTo` `miner`. `paidRaw` is the whole amount taken from the deposit in version 1, and what the miner received in version 3 | Your file says it was settled. In version 1 the miner received less than `paidRaw` if there were fees or a burn. No chain was checked |
| 8 | A `TimedOutRefunded` receipt fits, `finality` is `fixture_trusted` | `finished` true, `paidTo` `buyer`, `paidRaw` the refunded deposit | Your file says so. No chain was checked |

`state` is the channel's state, not the payment's: `Closed` once any readable event is closed or has exactly one receipt, for its own channel and deposit, else `Open`. It is null in rows 1, 2 and 6 and when no event is readable.

### Example timelines

Each line is one job with expiry 100, a deposit of 50, and `fixture_trusted`. `Settled` 50 means an `amount` of 50 in version 1, and four parts that add up to 50 in version 3:

| Saved events | Answer |
|---|---|
| Block 20 closed, `Settled` 50. Block 30 closed, `Settled` 50 | Row 7: the receipts agree on kind, channel and amount, in version 3 on each part. In version 3 it is `zero-miner-paid` if the miner's part is 0, as with fees of 50 |
| Block 20 closed, `Settled` 50. Block 30 open | Row 3: open after a receipt |
| Block 10 open. Block 101 closed, `TimedOutRefunded` 50 | Row 8: the refund follows an open view and comes after expiry |
| Block 101 closed, `TimedOutRefunded` 50 | Row 3: a refund with no earlier open view |
| Block 101 closed, `Settled` 50 | Version 1: row 7, because no open view came before it. Version 3: row 3, a settlement after expiry |
| Block 10 open. Block 20 closed, `Settled` 50 | Version 1: row 3. Both views can be true, but version 1 needs one that shows the receipt while the channel was open. It does not mean that the payment failed. Version 3: no conflict, so row 7, or `zero-miner-paid` if the miner's part is 0 |

### What counts as a conflict

- Block heights go down from one event to the next, or the channel's id, expiry or deposit changes.
- The channel is both open and closed at one height, open after it was closed, or open at or after a receipt from another event.
- One event has more than one receipt, or a receipt names another channel or an amount other than the deposit, such as only what the miner received. In version 3 the amount of a settlement is the sum of its four parts, and the amount of a refund is `refunded`.
- Two receipts differ in kind, or in version 3 in any part, or a refund appears twice.
- A refund comes at or before expiry, or on a closed view with no earlier open view.
- A settlement comes on an open view after expiry.
- Version 1 only: a settlement first appears on a closed view after an open one.
- Version 3 only: a settlement comes on a closed view after expiry.

Unknown is never written as 0.
Exit 0 means only that a report was printed. No report permits a payment or a retry.

## Write example cards

```sh
node scripts/reconcile-jobs.mjs --cases test/job-cases.json --out out
```

`test/job-cases.json` comes with this repository and holds 18 examples. The command prints `cases 18`.

Unlike `--file`, this writes files, here into the folder `out`. It is for made-up or publicly reported examples, not your own payment. The form of its `job-cases/1` input is not described here.
Each example writes `<id>.json`, `<id>.md` and `<id>.replay.json`.
A file of the same name is replaced without asking. Do not use both `a` and `a.replay` as ids: one would replace a file of the other.
