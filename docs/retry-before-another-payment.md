# What a saved evidence file can say

This page is a list of rules, not a guide you can run. The command it describes, and its example files, are not in this repository.
Every word in an evidence file is believed as written. `observed` is only a label: anyone who writes a file can put it there, and SAFE_TO_RETRY rests on it.
A clear is a field that says nothing is pending. A hold is a field that says a payment was made or may still be. A conflict is two fields that cannot both be true.

This is a whole evidence file. Its result is DO_NOT_RETRY, because the channel is Open:

```json
{"receipts":[],
 "channel":{"origin":"observed","value":{"channelId":"0x0bdfe2215f675434899b961f6097c4e1b19b586733336369753fb272632628bb","state":"Open","escrowRaw":"10515157354390945975"}},
 "terminal":{"origin":"observed","value":null},
 "voucher":{"origin":"asserted","value":null},
 "account":{"origin":"asserted","value":null},
 "nonce":{"origin":"asserted","value":null},
 "error":{"origin":"asserted","value":null}}
```

`"value":null` says that you have nothing for that field. Leaving the whole field out gives UNKNOWN.

This check reads one saved evidence file and returns one of SAFE_TO_RETRY, DO_NOT_RETRY, or UNKNOWN.
It does not send a payment, and it does not use the network, a key, or a signature.
A receipt is one saved record of a payment attempt.
A channel is the saved compute channel record, with a state and an escrow amount.
A voucher is the saved ledger record supplied beside that channel.
An account is the saved account record supplied beside the voucher.
A nonce is the saved label unused, consumed, or stale.
An error is the saved label not_sent, refused_local, unconfirmed, timeout, or unavailable.
Those labels are field values.
The required fields are receipts, channel, terminal, voucher, account, nonce, and error.
receipts is a list of records.
Each of the other fields is one record with origin and value.
A null value means that field was supplied empty.
A missing required field is UNKNOWN.
Observed means the record sets origin to observed.
Asserted means the record sets origin to asserted.
Asserted is only the caller stating the value.
The check does not contact a chain or a ledger, and it does not decide who wrote the file.
A terminal event is a supplied record whose name is ComputeChannel.Settled or ComputeChannel.TimedOutRefunded and whose channel id is supplied with it.
That record has no block height and no event index.
The check compares that channel id with the channel record in the file.
Raw means the exact integer string of an amount.
A null amount is empty, and it is not the integer zero.
An amount above zero means that integer string is above zero.
One atom is a difference of one between two exact integer strings.
An amount field that is a JSON number is refused.
A JSON number in some other field is outside that amount rule.
An unusable field is a supplied value the check refuses, including a bad amount, a bad label, or a voucher or account record that fails its own check.
SAFE_TO_RETRY means the file contains an observed clear and contains no observed hold, no unusable field, and no conflict.
An observed clear is an observed Closed channel together with an observed terminal event for the same channel id, an observed receipt state released whose settled and reserved amounts are exact integer strings and not above zero, or an observed receipt state refused_local whose settled and reserved amounts are empty or zero.
The escrow amount stored on a Closed record is not a hold by itself, and it is not a clear by itself.
A Closed record with no matching terminal event is neutral, so beside an observed receipt clear it leaves that clear unchanged, and with no other observed clear and no observed hold the file stays UNKNOWN.
An observed terminal event whose channel id does not match the channel record is a conflict.
An observed terminal event with no channel record is a conflict.
An observed nonce unused does not by itself return SAFE_TO_RETRY.
An observed error not_sent or refused_local does not by itself return SAFE_TO_RETRY.
Asserted evidence never produces SAFE_TO_RETRY.
SAFE_TO_RETRY speaks only about the fields in the file.
It does not say that a payment sent later will succeed.
It does not authorize sending a payment.
DO_NOT_RETRY means the file contains an observed hold and contains no unusable field and no conflict.
An observed hold includes a receipt state pending or settled, a receipt amount above zero, a receipt state released with an amount above zero, a channel state Open or PendingAck or Settling, an escrow amount above zero on those three states, a nonce consumed, or a voucher record whose conservation result is CONSERVES and whose issued result is EQUAL.
A channel state Open, PendingAck, or Settling is a hold even when the escrow string is zero.
A field that would be a hold can still be UNKNOWN when another supplied field conflicts or is unusable.
A refused_local receipt with an amount above zero is a conflict.
DO_NOT_RETRY means do not send a payment from this file.
UNKNOWN means the supplied file does not decide.
Do not send a payment from an UNKNOWN result.
Do not remove a field and run the check again to seek a different verdict.
A timeout or an unconfirmed error with no observed clear and no observed hold is UNKNOWN.
A timeout or an unconfirmed error beside an observed clear is SAFE_TO_RETRY only when that file also has no observed hold, no unusable field, and no conflict.
The error label does not tell the check why the file was written.
A conflict among the supplied fields is UNKNOWN.
The check compares particular fields, and it does not find every contradiction a file could contain.
Two receipts that differ in channel id, state, settled amount, or reserved amount are UNKNOWN.
When a receipt amount is present and the channel amount is usable, a difference from the escrow amount is UNKNOWN, including one atom, and a Closed record with no matching terminal event does not make its stored escrow usable for that comparison.
An asserted hold beside a clear is UNKNOWN.
The file is not proof that every record of a payment exists outside it.
SAFE_TO_RETRY and DO_NOT_RETRY both exit 0.
Exit 0 is the process status.
Read the verdict word.
Exit 0 is not permission to pay.
UNKNOWN exits 2.
Help with no file, a missing file, and an unreadable file also exit 2 and print no verdict.
Exit 2 by itself is not a verdict.
Read the output: a verdict is one line of JSON on standard output, and those three print a message on standard error.

## Worked examples

The commands below ran from the root of the source checkout this page was written in, where io/ and fixtures/ are top level folders.
This repository holds neither folder, so it holds neither the command nor the three example files.
Each line after a command is what that command printed there.
The command uses Node and the TypeScript compiler in observatory/node_modules, or the compiler in the directory named by the DEPS variable.
The local tool reconcile_before_retry calls the same function.
Its result is a surrounding message, and the command prints the function answer alone.
A file name does not prove a capture.
A block height and an event index name where a file was built.
The check does not read them as fields.

### SAFE_TO_RETRY

Captured settlement at block 1497398, event 1419.
The channel record in the file is Closed.
The terminal event in the file is ComputeChannel.Settled for the same channel id.
The escrow figure on that Closed record is in the file.
The verdict is about those saved fields.
It does not say to pay that settled attempt again.

`node io/retry-reconcile.mjs fixtures/retry-examples/captured-settled-1497398-event-1419.json`
{"verdict":"SAFE_TO_RETRY","evidence":["channel state Closed","terminal event ComputeChannel.Settled","channel id 0x0bdfe2215f675434899b961f6097c4e1b19b586733336369753fb272632628bb"]}
The process exits 0.
Exit 0 is the process status.
Read the verdict word.
Exit 0 is not permission to pay.

### DO_NOT_RETRY

Captured open channel at block 1497397.
That block is the parent of the settlement above in the capture.
The channel state in the file is Open.
The check reads that state.
It does not read the parent relation.

`node io/retry-reconcile.mjs fixtures/retry-examples/captured-open-1497397.json`
{"verdict":"DO_NOT_RETRY","evidence":["channel state Open","channel escrow raw 10515157354390945975"]}
The process exits 0.
DO_NOT_RETRY means do not send a payment from this file.
Exit 0 is not permission to pay.

### UNKNOWN

This file is a Closed channel record from block 1497398 with the terminal value set to null.
The settlement example above uses ComputeChannel.Settled from that same block.
This file omits that event.
The verdict does not say the block contained no event.

`node io/retry-reconcile.mjs fixtures/retry-examples/captured-closed-1497398.json`
{"verdict":"UNKNOWN","evidence":["no observed evidence that no payment is pending"]}
The process exits 2.
UNKNOWN means the supplied file does not decide.
Do not send a payment from an UNKNOWN result.
Do not remove a field and run the check again to seek a different verdict.
Help with no file, a missing file, and an unreadable file also exit 2 and print no verdict.
Exit 2 by itself is not a verdict.
