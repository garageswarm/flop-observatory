# Which jobs finished

This command reads one file you saved about payments in FLOP compute channels and says what that file shows for each job.
It uses no network, key or signature, and sends no payment.
It believes the file: `finality` and `origin` are words anyone can write there, and no blockchain is checked.

## Check one saved file

From `observatory/`, after `npm run build`:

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

- A file has at most 64 jobs and 65,536 bytes, and a job at most 64 events.
- `id` is your name for the job. A repeated id, in any letter case, refuses the file.
- `origin` is `observed` (you saved what a node reported) or `asserted` (someone only says so).
- `finality` may be left out. `fixture_trusted` means "treat these blocks as final". It is your own word, also for a real payment: write it only if you accept these blocks as final. `RPC_REPORTED` means one node reported them, which is not enough.
- An event is the channel as seen at one block: `now` is the block height, `expiry` the last block before a refund is possible, `escrow` the deposit in raw units. Write numbers as strings of digits.
- 1 FLOP is 1000000000000000000 raw units, a 1 followed by 18 zeros. Every number in `escrow`, `amount` and `paidRaw` is in whole raw units, with no decimal point: 3.5 FLOP is `"3500000000000000000"`. The `50` in the examples is 50 raw units, not 50 FLOP.
- `receipts` holds the receipt saved at that block, if any: `ComputeChannel.Settled` (the job was settled and the miner paid, less fees) or `ComputeChannel.TimedOutRefunded` (the buyer got the deposit back). Its `amount` must equal the deposit, as explained below.

A refused file prints no report and exits 2. `reconcile-jobs: schema` means the file is missing, is not JSON, or has a missing, extra or wrong field. `Refused: saved JSON file rejected by bounded loader.` means it is too large, for example, or not a plain file.

## What `amount` means

In a `Settled` receipt, `amount` is everything the settlement took from the deposit, so it equals the deposit. It is not what the miner received. The validator fee, the audit fee and any burn come out of it, and the miner receives the rest.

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
- On a finished row, `paidRaw` repeats `amount`. When `paidTo` is `miner`, it is still the whole 3.5 FLOP and not the miner's 2.975.

This command never shows what the miner received. `check-payment` reads it from a recording of the block, so you need not know it before:

```sh
node dist/cli.js check-payment --recording fixtures/payment-456258-with-channel --channel 0xb9cf90c5cbe33c93aa50e8d97bb270efb78a38e130cfa8ff4095f572aea7f6ba --format human
```

`Miner payout (raw)` is what the miner received, and `Gross settlement (raw)` is the whole amount. To record your own block, see [Check your own job](../README.md#check-your-own-job).

If you already expect a payout, add `--amount 2.975` to compare it with the recording. It is optional: without it, the two lines that compare say `UNKNOWN (no --amount given)`. It is not the `amount` of a receipt:

| | What it is | Unit | In this job |
|---|---|---|---|
| `amount` in the saved file | The whole deposit | Raw units | `"3500000000000000000"` |
| `--amount` of `check-payment` | What you expect the miner received | Decimal FLOP | `2.975` |

## What the answer means

The first row that fits decides. In rows 1 to 6 `needsChecking` is true: do not pay again on that answer.

| # | What the saved events show | What the answer says | Why |
|---|---|---|---|
| 1 | The job is `asserted` | `finished` false, `checkReason` `asserted` | Only a claim. The events are not read |
| 2 | No events | `finished` false, `checkReason` `missing` | Nothing to judge |
| 3 | Events in conflict (listed below) | `finished` false, `hold` and `checkReason` `reconcile` | They do not fit together. Later events do not repair it |
| 4 | A closed view without a receipt, and no receipt at a lower block; or an unreadable event; or open after its expiry | `finished` false, `hold` and `checkReason` the first of `closed-no-receipt`, `unreadable`, `expired-open` | The end is not shown. Only a later refund that fits lifts `expired-open` |
| 5 | No receipt, channel still open | `finished` false, `checkReason` `open-view` | No end is saved |
| 6 | Receipts agree, `finality` is not `fixture_trusted` | `finished`, `paidTo`, `paidRaw` and `terminal` `UNKNOWN`, `checkReason` `finality` | Nothing in the file says the block is final |
| 7 | `Settled` receipts agree, `finality` is `fixture_trusted` | `finished` true, `paidTo` `miner`, `paidRaw` the whole amount taken from the deposit | Your file says it was settled. The miner received less if there were fees or a burn. No chain was checked |
| 8 | A `TimedOutRefunded` receipt fits, `finality` is `fixture_trusted` | `finished` true, `paidTo` `buyer`, `paidRaw` the refunded deposit | Your file says so. No chain was checked |

`state` is the channel's state, not the payment's: `Closed` once any readable event is closed or has exactly one receipt, for its own channel and deposit, else `Open`. It is null in rows 1, 2 and 6 and when no event is readable.

### Example timelines

Each line is one job with expiry 100, a deposit of 50, and `fixture_trusted`:

| Saved events | Answer |
|---|---|
| Block 20 closed, `Settled` 50. Block 30 closed, `Settled` 50 | Row 7: the receipts agree on kind, channel and amount |
| Block 20 closed, `Settled` 50. Block 30 open | Row 3: open after a receipt |
| Block 10 open. Block 101 closed, `TimedOutRefunded` 50 | Row 8: the refund follows an open view and comes after expiry |
| Block 101 closed, `TimedOutRefunded` 50 | Row 3: a refund with no earlier open view |
| Block 10 open. Block 20 closed, `Settled` 50 | Row 3: a settlement first seen on a closed view after an open one. Both views can be true, but this strict rule needs one that shows the receipt while the channel was open. It does not mean that the payment failed |

### What counts as a conflict

- Block heights go down from one event to the next, or the channel's id, expiry or deposit changes.
- The channel is both open and closed at one height, open after it was closed, or open at or after a receipt from another event.
- One event has more than one receipt, or a receipt names another channel or an amount other than the deposit, such as only what the miner received.
- Two receipts differ in kind, or a refund appears twice.
- A refund comes at or before expiry, or on a closed view with no earlier open view.
- A settlement comes on an open view after expiry, or first appears on a closed view after an open one.

Unknown is never written as 0.
Exit 0 means only that a report was printed. No report permits a payment or a retry.

## Write example cards

```sh
node scripts/reconcile-jobs.mjs --cases stated.json --out out
```

Unlike `--file`, this writes files. It is for made-up or publicly reported examples, not your own payment, and its `job-cases/1` input is not described here.
Each example writes `<id>.json`, `<id>.md` and `<id>.replay.json`.
A file of the same name is replaced without asking. Do not use both `a` and `a.replay` as ids: one would replace a file of the other.
