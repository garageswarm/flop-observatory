# Payment evidence and open questions

Four public threads ask about payments: issues 3668, 3667 and 3691, and issue 1 of a starter repository. This page lists what public chain records show about each. It is a record of those cases, not a guide to checking your own payment.
Status UNKNOWN means that the records do not settle the question.

## Words used here

* A channel holds one buyer's deposit for one miner. Open means that the deposit is held. Closed means that it was paid out or returned.
* An extrinsic is one submitted call in a block. Its number is its place in that block. The signer is the account that signed it.
* An event is one thing the chain recorded while running a call. `Balances.Withdraw` takes an amount out of an account, `Balances.Deposit` adds one, and `Balances.Transfer` moves one between accounts.
* `ComputeChannel.TimedOutRefunded` returns a deposit to the buyer. `ComputeChannel.Settled` pays the miner. Either one ends the channel, so this page also calls them terminal events.
* Raw amounts are whole numbers: 1 FLOP is 1000000000000000000 raw.
* A read is a set of questions put to one public node. A sampled finalized head is the latest block that node called final at that moment.
* Null means that the node returned no record.

## What the records show

* Issue 3668. Status: UNKNOWN. The two channels were observed Open and then Closed at blocks 1,336,103 and 1,336,104, and at blocks 1,336,875 and 1,336,876, respectively. The indexed calls were extrinsics 106 and 142, both `ComputeChannel.timeout`. Each signer matched the agent in the corresponding stored record. These observations alone do not show wallet credit or what happened between samples.
* Starter repository issue 1. Status: UNKNOWN. A saved read observed Open at block 1,408,080 and Closed at block 1,408,081. The recorded events appear below. The maintainer’s comparison is still open.
* Issue 3667, opening receipt. Status: UNKNOWN. The redacted receipt alone gives no location to match to the chain record. A public payment reference would help.
* Issue 3667, first channel. Status: UNKNOWN. Adjacent Open and Closed observations match extrinsic 19 and two named channel events. The reason the Chat display differed from the sampled account record is still open.
* Issue 3667, other two channels. Status: UNKNOWN. Both channel keys returned null at block 1,165,222 and at sampled head 1,462,429. A terminal block or original transaction reference for each would help.
* Issue 3691. Status: UNKNOWN. A saved response from one public Testnet node shows an outer success event and a posted claim. The recorded transaction contains no terminal event for that claim. The payer, exact amount and matching movement remain unconfirmed. The next step is to look for an existing public record of the terminal event.

## Issue 3668

The first channel was observed as PendingAck at block 1,334,885 and Open at block 1,334,886. The second was absent at block 1,335,609 and Open at block 1,335,610. No PendingAck observation was recorded for the second. These opening observations are separate from the later Open and Closed samples. The read made 379 calls to one node and sampled finalized heads 1,431,922 and 1,431,929.

At block 1,336,104, extrinsic 106:

* Event 791, `Balances.Withdraw`: 130765000388302773 raw (0.130765000388302773 FLOP) from the signer.
* Event 792, `Balances.Transfer`: 8000000000000000000 raw (8 FLOP) to the signer.
* Event 793, `ComputeChannel.TimedOutRefunded`: 8000000000000000000 raw (8 FLOP).
* Event 794, `Balances.Deposit`: 130765000388302773 raw (0.130765000388302773 FLOP) to another recorded account.

At block 1,336,876, extrinsic 142:

* Event 1097, `Balances.Withdraw`: 110756732483260818 raw (0.110756732483260818 FLOP) from the signer.
* Event 1098, `Balances.Transfer`: 8000000000000000000 raw (8 FLOP) to the signer.
* Event 1099, `ComputeChannel.OfferOpenFailed`: `failed_offer_opens` 1220.
* Event 1100, `ComputeChannel.TimedOutRefunded`: 8000000000000000000 raw (8 FLOP).
* Event 1101, `Balances.Deposit`: 110756732483260818 raw (0.110756732483260818 FLOP) to another recorded account.

In each block, the balance events belong to the same extrinsic as the timeout call. The event numbers are their own places in the block. The read does not identify a transaction fee, who arranged for either call to be sent (the signer only shows which account signed it), or what caused the timeouts. The reporter replied, “that matches our ledger.” [Issue 3668 thread](https://github.com/flop-labs/network/issues/3668#issuecomment-7722781284)

## Issue 3667

The reporter said Chat still showed about 0.19 FLOP available for inference after reload and Refresh. The requested raw read at 19:58 UTC on 15 Dec made 28 calls to one endpoint. The sampled finalized heads were 1,462,423 and 1,462,429.

The first channel was observed Open at block 1,165,221 and Closed at block 1,165,222. At that second block, extrinsic 19 is `ComputeChannel.timeout`. Event 131 is `ComputeChannel.OfferOpenFailed`, with `failed_offer_opens` 15. Event 132 is `ComputeChannel.TimedOutRefunded`, with `refunded` 500000000000000000 raw (0.5 FLOP). The stored agent’s account bytes match the account key in the receipt. Both other channel keys returned null at block 1,165,222 and at sampled head 1,462,429.

At block 1,462,429 the recorded account fields were `free` 1769465013595415106 raw (1.769465013595415106 FLOP), `reserved` 0 raw (0 FLOP), and `nonce` 3. The difference from the reported Chat display remains unexplained. A [reply with the raw read](https://github.com/flop-labs/network/issues/3667#issuecomment-7749777507) was posted 15 Dec 21:04:38 UTC.

## Starter repository issue 1

The read observed Open at block 1,408,080 and Closed at block 1,408,081. The entry also showed Closed at sampled head 1,448,465. At block 1,408,081, extrinsic 11 is `ComputeChannel.settle`, and its signer matches the stored miner. The read used 25 calls to one endpoint. The indexed event was at the supplied block.

* Event 88, `ComputeChannel.ValidatorFeeAccrued`: `amount` 708400000000000000 raw (0.7084 FLOP). Its `source` and `fee_account` match the sending and receiving accounts in `Balances.Transfer` at index 87.
* Event 90, `ComputeChannel.AuditFeeEarmarked`: `amount` 50600000000000000 raw (0.0506 FLOP). The event carries no account field.
* Event 95, `ComputeChannel.Settled`: `miner_paid` 4301000000000000000 raw (4.301 FLOP), `burned` 0 raw (0 FLOP), `aggregate_gn` 288334, and `cooperative` true. `Balances.Transfer` at index 89 records the same amount to the signer.
* Event 97, `TransactionPayment.TransactionFeePaid`: `actual_fee` 2095980461105612762 raw (2.095980461105612762 FLOP), `tip` 400000000000000000 raw (0.4 FLOP). Its `who` matches the signer.

These are the individual recorded amounts. The starter repository’s script is `check_vouchers.py`. No output from that script is available for this comparison. The [reply with the chain evidence](https://github.com/kvzuobai/flop-agent-starter/issues/1#issuecomment-7734191939) was posted 15 Dec 12:01:30 UTC.

## Share a case of your own

If a block is missing, a channel stays locked, or a balance does not match, open an issue in this repository. An issue is public, and so is everything in it.

* Enough to start: the network, the channel ID, the block number and the amount. These are already public on the chain. They can link your account to you once you post them.
* Never post: a private key, a seed phrase, a password, an API key or an access token.
* Remove from a receipt first: names, email addresses, private web addresses, and the text of your request and of the answer.
* If you are not sure about a field, leave it out and say that you did.
