# Saved payment records and retries

These four commands read payment files you saved and print JSON. They use no network, check no signature and no blockchain, and send no payment. An answer repeats what your files say. It is never permission to pay.

Run them from `observatory/`, after `npm run build`.

## Where the files come from

Your own payment software has to save them. No command here writes an x402 or Tempo evidence file.

- **FLOP**: payments in the network's own compute channels. [Which jobs finished](job-reconciliation.md) shows that file. The `amount` in its receipt is the whole deposit, not what the miner received.
- **x402**: a way to pay for a web request. Save the payment payload your client sent (an `authorization`), then that payload with the server's settle response (a `settle`).
- **Tempo**: the server returns a payment receipt as one line of base64url text. Save that text.

The output calls these three systems rails. A job is one payment you gave a name. A record is unreadable when a field is missing, extra or wrong, or when it reports a refund or a failed payment. On x402 so is an accepted `amount` of 0, or another network, asset or payee than in your configuration.

## x402 and Tempo jobs

```sh
echo '{"network":"eip155:8453","asset":"0x1111111111111111111111111111111111111111","payTo":"0x2222222222222222222222222222222222222222"}' > x402-config.json
cat > x402-evidence.json <<'END'
{"v":"x402-evidence/1","records":[{"job":"order-7","kind":"authorization","paymentPayload":{"x402Version":2,
"accepted":{"scheme":"exact","network":"eip155:8453","asset":"0x1111111111111111111111111111111111111111","amount":"1000","payTo":"0x2222222222222222222222222222222222222222","maxTimeoutSeconds":60,"extra":{}},
"payload":{"authorization":{"from":"0x3333333333333333333333333333333333333333","to":"0x2222222222222222222222222222222222222222","value":"1000","validAfter":"0","validBefore":"1760000000","nonce":"0x4444444444444444444444444444444444444444444444444444444444444444"}}}}]}
END
node scripts/x402-jobs.mjs --config x402-config.json --evidence x402-evidence.json
```

The row for `order-7` has `"finished": false` and `"checkReason": "settlement_pending"`. A `settle` record has one more field, `settleResponse`. A Permit2 payment must name the x402 proxy `0x402085c248eea27d92e8b30b2c58ed07f9e20001` as spender. Check that address yourself on a block explorer.

```sh
echo '{"chainId":"1"}' > tempo-config.json
node -e 'const receipt=Buffer.from(JSON.stringify({method:"tempo",reference:"0x"+"5".repeat(64),status:"success",timestamp:"2026-01-01T00:00:00Z"})).toString("base64url");console.log(JSON.stringify({v:"tempo-evidence/1",records:[{job:"order-8",intent:"charge",credentialType:"transaction",receipt}]}))' > tempo-evidence.json
node scripts/tempo-jobs.mjs --config tempo-config.json --evidence tempo-evidence.json
```

`intent` is `charge` (one payment) or `session` (a channel that pays for many requests). A charge also has a `credentialType`: `transaction`, `hash`, or `proof`, which moves no money. A `subscription` is always unreadable.

A file holds at most 64 records. Records with the same `job` belong together, and one without `job` refuses the file. `--document` instead of `--evidence` takes a `job-reconciliation/2` file. No command here writes one: the printed report has the same `v` but is not one.

The first row that fits decides. In every row `needsChecking` is true. In rows 1 to 5 `finished` is false, and `paidTo`, `paidRaw` and `terminal` are null. In row 6 all four are `UNKNOWN`. `hold` repeats the word in rows 3 and 4 and is null in the others. Rows 1 and 2 need a `--document` file: skip them if you have none.

| # | What the saved x402 records show | `checkReason` | Why |
|---|---|---|---|
| 1 | The job is `asserted` | `asserted` | Only a claim |
| 2 | No events | `missing` | Nothing to judge |
| 3 | Two different authorizations; or one authorization with two different transactions, with another `amount`, `validAfter`, `validBefore` (Permit2: `deadline`) or `resource`, or settled for another amount. Nothing is shared as in row 4 | `reconcile` | One job is one payment |
| 4 | An unreadable record, or an authorization or transaction that another job in the file also shows | `unreadable` | A payment may be hidden in it, or counted twice |
| 5 | Authorizations, no settle | `settlement_pending` | No settlement is saved. An expired one may have been used |
| 6 | A settle | `finality` | The server says so. No chain was checked |

| # | What the saved Tempo records show | `checkReason` | Why |
|---|---|---|---|
| 1 | The job is `asserted` | `asserted` | Only a claim |
| 2 | No events | `missing` | Nothing to judge |
| 3 | Records of any two kinds (charge, session, proof), two different charges, or two different sessions. Nothing is shared as in row 4 | `reconcile` | One job is one payment |
| 4 | An unreadable record, or a payment, channel or transaction reference that another job in the file also shows | `unreadable` | A payment may be hidden in it, or counted twice |
| 5 | Only proofs | `proof-no-payment` | A proof moves no money |
| 6 | One charge or one session, saved once or more | `finality` | The server says so. No chain was checked |

Examples: the same Tempo charge saved twice, or one session with several transactions, is row 6. Two `transaction` or `hash` charges whose `reference` values differ in more than letter case, and are in no other job, are row 3, even beside an unreadable record.

Exit 0 is a report. Exit 2 is a refusal with no report. A last word `config`, `file` or `schema` points to the configuration, the evidence file or the document. `x402-jobs: schema` can also mean that any of them could not be opened. `Refused: saved JSON file rejected by bounded loader.` means that one is too large, for example, or not a plain file. Every run first prints `warning: replay across files is not checked`: a payment saved in two files is not noticed.

## Could a retry pay twice

```sh
node scripts/verdict-envelopes.mjs --input x402-evidence.json --config x402-config.json > first.json
```

It reads one FLOP, x402 or Tempo file from above, or a `job-reconciliation/2` file. An x402 or Tempo file needs `--config`. A FLOP file takes none.

It prints one line per job, then the replay warning. Here the line ends with `"verdict":"COULD_PAY_TWICE","verdictBasis":"pending_authorization"`.

| # | Payment system, then `checkReason` or who was paid | Verdict and basis | Why |
|---|---|---|---|
| 1 | FLOP, `paidTo` `miner`, `paidRaw` more than 0 | `COULD_PAY_TWICE`, `settled_trusted` | Your file says it was settled. The miner received less than `paidRaw` if there were fees or a burn |
| 2 | FLOP, `paidTo` `miner`, `paidRaw` 0 | `UNKNOWN`, `settled_zero_trusted` | Your file records an amount of 0 |
| 3 | FLOP, paid back to the buyer | `UNKNOWN`, `refunded_trusted` | Your file says it was refunded |
| 4 | FLOP, `open-view` | `COULD_PAY_TWICE`, `open` | No end is saved |
| 5 | FLOP, `reconcile` | `COULD_PAY_TWICE`, `hold` | The events conflict |
| 6 | FLOP, `expired-open` | `COULD_PAY_TWICE`, `hold` | No refund is shown |
| 7 | FLOP, `closed-no-receipt` | `COULD_PAY_TWICE`, `hold` | Who got the deposit is not shown |
| 8 | FLOP, `unreadable` | `COULD_PAY_TWICE`, `hold` | A payment may be hidden |
| 9 | FLOP, `asserted` | `UNKNOWN`, `asserted` | Only a claim |
| 10 | FLOP, `missing` | `UNKNOWN`, `missing` | Nothing to judge |
| 11 | FLOP, `finality` | `COULD_PAY_TWICE`, `untrusted_finality` | An end is shown, but not as final |
| 12 | x402, `settlement_pending` | `COULD_PAY_TWICE`, `pending_authorization` | No settlement is saved |
| 13 | x402, `reconcile` | `COULD_PAY_TWICE`, `hold` | The records conflict |
| 14 | x402, `unreadable` | `COULD_PAY_TWICE`, `hold` | A payment may be hidden |
| 15 | x402, `asserted` | `UNKNOWN`, `asserted` | Only a claim |
| 16 | x402, `missing` | `UNKNOWN`, `missing` | Nothing to judge |
| 17 | x402, `finality` | `COULD_PAY_TWICE`, `unverified_claim` | The server says it was paid |
| 18 | Tempo, `proof-no-payment` | `UNKNOWN`, `proof_no_payment` | A proof moves no money |
| 19 | Tempo, `reconcile` | `COULD_PAY_TWICE`, `hold` | The records conflict |
| 20 | Tempo, `unreadable` | `COULD_PAY_TWICE`, `hold` | A payment may be hidden |
| 21 | Tempo, `asserted` | `UNKNOWN`, `asserted` | Only a claim |
| 22 | Tempo, `missing` | `UNKNOWN`, `missing` | Nothing to judge |
| 23 | Tempo, `finality` | `COULD_PAY_TWICE`, `unverified_claim` | The server says it was paid |

`charge.charged` copies `paidRaw` in row 1. In every other row it is 0.

In row 1 both are the whole amount the settlement took from the deposit, fees and burn included. They are not what the miner received. In a file that records the real job settled in block 456258, both are 3500000000000000000 raw units (3.5 FLOP), but the miner received 2.975 FLOP. 1 FLOP is 1000000000000000000 raw units, a 1 followed by 18 zeros. `check-payment` shows the miner's own amount: see [What `amount` means](job-reconciliation.md#what-amount-means).

No verdict says that a retry is safe. The `disclosure` in each line says: `Charged 0 is a decision not to charge, not a payment fact. UNKNOWN is not a lower risk than COULD_PAY_TWICE and never means safe to retry.` So a 0 does not show that no money moved.

A refusal prints one line. Exit 2 means the arguments are wrong. Exit 4 means a file is: `loader` could not load it, `file` could not read it as JSON or evidence, `schema` and `config` found wrong fields. Exit 1 is an unexpected failure. Use the lines only after exit 0.

## May this purchase be tried again

List every payment attempt for one purchase in an inventory. Name each attempt's saved line by its SHA-256, taken without the last line feed:

```sh
printf %s "$(cat first.json)" | shasum -a 256
cat > inventory.json <<'END'
{"v":"gs-retry-inventory/1","invocationId":"purchase-1","sealed":true,"reserved":false,"attempts":[
 {"attemptId":"try-1","rail":"x402","envelopeDigest":"e0106cf6d91b9183610e7f225a07a3a60bc7ad19d47978d989529bd75401044e"},
 {"attemptId":"try-2","rail":"tempo","envelopeDigest":null}]}
END
node scripts/retry-decision.mjs --inventory inventory.json --envelope first.json
```

This prints `"decision":"HOLD"`. Save each verdict line in its own file and repeat `--envelope` for each.

`sealed` is your word that the list is complete. `reserved` is your word that a retry or a review is already reserved. An attempt on another payment system cannot be listed: leave `sealed` false.

First each attempt gets a state from its saved line. Only `CLEAR` does not block.

| # | Verdict and basis of the saved line | State | Why |
|---|---|---|---|
| 1 | `UNKNOWN`, `refunded_trusted` | `CLEAR` | Your file says it was refunded |
| 2 | `UNKNOWN`, `settled_zero_trusted` | `CLEAR` | Your file records an amount of 0 |
| 3 | `COULD_PAY_TWICE`, `settled_trusted` | `PAID` | Your file says it was paid |
| 4 | `COULD_PAY_TWICE`, `open` | `LIVE` | No end is saved |
| 5 | `COULD_PAY_TWICE`, `pending_authorization` | `LIVE` | No settlement is saved. It blocks even after expiry |
| 6 | `COULD_PAY_TWICE`, `hold` | `UNKNOWN` | The records conflict or do not show the end |
| 7 | `COULD_PAY_TWICE`, `untrusted_finality` | `UNKNOWN` | The end is not shown as final |
| 8 | `COULD_PAY_TWICE`, `unverified_claim` | `UNKNOWN` | Only the server says so |
| 9 | `UNKNOWN`, `asserted` | `UNKNOWN` | Only a claim |
| 10 | `UNKNOWN`, `missing` | `UNKNOWN` | Nothing to judge |
| 11 | `UNKNOWN`, `proof_no_payment` | `UNKNOWN` | It shows no payment, and rules none out |
| 12 | No saved line (`null`) | `UNKNOWN` | Nothing to judge. `checkReason` is `no_envelope` |

Then the first row that fits decides the purchase. `reasonCode` is the word shown, after `track2b.`.

| # | What the list shows | Decision, outcome and reason | Why |
|---|---|---|---|
| 1 | Sealed, not reserved, at least one attempt, all `CLEAR`, no two attempts name one job | `ELIGIBLE_FOR_OWNER_REVIEW`, `VERIFIED`, `eligible_for_owner_review` | Nothing in your files blocks it |
| 2 | Reserved, and at least one of these: not sealed, not all `CLEAR` | `HOLD`, `REFUTED`, `reserved_while_could_pay_twice` | An earlier attempt may still count |
| 3 | An attempt is `PAID` | `HOLD`, `REFUTED`, `prior_attempt_paid` | Your file says it was paid |
| 4 | An attempt is `LIVE` | `HOLD`, `REFUTED`, `prior_attempt_live` | No end is saved for it |
| 5 | Reserved | `HOLD`, `REFUTED`, `already_reserved` | A retry or a review is reserved |
| 6a | Not sealed | `HOLD`, `UNVERIFIABLE`, `inventory_unsealed` | An attempt may be missing |
| 6b | No attempts | `HOLD`, `UNVERIFIABLE`, `empty_inventory` | Nothing to judge |
| 6c | Two attempts name one job | `HOLD`, `UNVERIFIABLE`, `attempts_share_job` | One payment may be listed twice |
| 6d | An attempt is `UNKNOWN` | `HOLD`, `UNVERIFIABLE`, `prior_attempt_unknown` | It may have been paid |

Two attempts name one job when their saved lines have the same payment system and the same job id, ignoring letter case.

`REFUTED` means a known reason blocks the retry. `UNVERIFIABLE` means something is not known. `couldPayTwice` is false when the list is sealed and no listed attempt blocks, else true. False does not mean that no payment happened or that a retry is safe.

Examples: reserved and not sealed is row 2, not 5 or 6a. Neither sealed nor reserved, with just one attempt, `UNKNOWN`, is row 6a.

An empty list is always `HOLD`, with no `blockingAttempts`:

| # | `sealed`, `reserved` | Outcome and reason | `couldPayTwice` | `inventoryBlocks`, in order | Why |
|---|---|---|---|---|---|
| 1 | true, false | `UNVERIFIABLE`, `empty_inventory` | false | `empty_inventory` | Nothing to judge |
| 2 | false, false | `UNVERIFIABLE`, `inventory_unsealed` | true | `inventory_unsealed`, `empty_inventory` | An attempt may be missing |
| 3 | true, true | `REFUTED`, `already_reserved` | false | `empty_inventory`, `already_reserved` | A retry or a review is reserved |
| 4 | false, true | `REFUTED`, `reserved_while_could_pay_twice` | true | `reserved_while_could_pay_twice`, `inventory_unsealed`, `empty_inventory`, `already_reserved` | As in rows 2 and 3 |

`ELIGIBLE_FOR_OWNER_REVIEW` is a question for the owner. It is no permission to pay, and `autoRetry` is always false. `VERIFIED` means only that your files agree with these rules. Nothing was checked on a chain.

Both decisions exit 0, so read `decision`. The other exit codes are as above.

## Known limits

- No check of an x402 or Tempo payment on its chain exists here, so those jobs are never finished, paid or `CLEAR`.
- x402 `batch` and `upto` payments, Tempo subscriptions and refunds of unused session deposits are not understood.
- One payment channel listed under two job names in two saved lines is not noticed.

## Strict finality

`--strict-finality yes` makes three views state no outcome, because one node's report proves none. The default is `no`.

```sh
node dist/cli.js channel-outcomes --recordings fixtures/testnet-1014049-note/bundles/open-1064137 --strict-finality yes
touch accounts.txt
node dist/cli.js miner-board --recordings fixtures/testnet-1014040-window --ours accounts.txt --strict-finality yes
```

`--ours` is a text file of public miner accounts, one per line, or empty. With `yes`, every `status` is `UNKNOWN`. The board lists no miners. It counts how many recorded blocks link to the head the node called final, or says `UNKNOWN` when no block has the links to check. A wrong flag value or another error is one `flop-observatory:` line and exit 2.

The third view is the public static page:

`node dist/live-page-bin.js --recording <status folder> --out <new folder> --ours accounts.txt --now 2026-11-09T23:47:41Z --board-recording <board folder> --strict-finality yes`

Here `yes` changes only the miner board and its `board.json`, so without `--board-recording` it changes no file. It also exits 4 when "strict finality" stands elsewhere on the page or in `run.json`, `snapshot.json`, `status.json` or `upgrade.json`.
