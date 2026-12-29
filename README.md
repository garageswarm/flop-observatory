# FLOP Observatory

This tool checks recorded payment evidence on the FLOP test network (testnet), where buyers pay miners to run AI models (inference). If your job failed, it can help you read the recorded payment, but it cannot tell you why the job failed or whether the miner did the work.

A buyer's deposit is held (in escrow) in a compute channel, the network's record of that buyer's payment to one miner. The block that pays the channel out is its settlement block. The tool reads that block and shows the buyer and miner account IDs recorded for the channel, what payment the node reported and which costs can be identified. An account ID does not say which person or company it belongs to. The tool holds no key, signs nothing and spends nothing. A missing fact is never shown as zero.

## What you need to check your own payment

Find these two values in the record your payment tool, or the service that ran the job, saved when the job was paid:

- The testnet block number where the channel settled (a decimal number).
- The channel ID (0x followed by 64 lowercase hex digits).

If your payment tool supplied a `justweight-receipt/1` file, look for `flopSettlement.settledBlock` and `flopSettlement.channelId`. If either is missing or the block is null, ask the service that ran the job for both settlement details. This checker cannot look them up from an inference request ID or wallet address.

If you have no settlement record, try the saved examples below instead; do not substitute their identifiers for your own.

## Try the saved examples offline

You need Node.js 22.18 or later and npm. On this repository's web page, use the Code button to clone it or download it as a ZIP. Open a terminal in the repository's `observatory` folder.

Run these three commands:

```sh
npm ci
npm run build
node dist/cli.js self-check
```

Installation needs the npm registry or a filled npm cache; the self-check itself is offline. It prints PASS when the two shipped payment examples still give exactly the receipts saved with them. PASS says nothing about your own payment or about a live service.

To see the answer for one saved example, run `node dist/cli.js check-payment --recording fixtures/payment-456258-with-channel --channel 0xb9cf90c5cbe33c93aa50e8d97bb270efb78a38e130cfa8ff4095f572aea7f6ba --amount 2.975 --format human`. Read the lines `Buyer`, `Miner`, `Miner payout (raw)` and `Verified miner transfer matches caller amount` first. FLOP amounts appear beside their exact raw integers.

For options, run `node dist/cli.js check-payment --help` from the same folder. Flags take a space before their value, not an equals sign. The build does not put a command on your PATH.

## Testnet and devnet

The payment commands on this page use testnet. Devnet is a separate development network, and its data says nothing about your testnet payment. Some other commands in this package use devnet unless told otherwise. [observatory/README.md](observatory/README.md) names the network of each.

## Check your own job

The commands below use the block, channel and amount of one example job. Put in your own three values before you run them, or you will check that job and not yours. Skip `cd observatory` if you are already in that folder.

```sh
cd observatory
npm ci
npm run build
node dist/cli.js record-payment --height 456258 --channel 0xb9cf90c5cbe33c93aa50e8d97bb270efb78a38e130cfa8ff4095f572aea7f6ba --out job-456258 --voucher yes
node dist/cli.js check-payment --recording job-456258 --channel 0xb9cf90c5cbe33c93aa50e8d97bb270efb78a38e130cfa8ff4095f572aea7f6ba --amount 2.975 --format text
```

`--voucher yes` also saves the network's voucher records, so that the voucher lines of the answer can say more than UNKNOWN. You can leave it out.

Put in your own values:

1. `--height`: the block height where your channel was settled.
2. `--channel`: your 32 byte channel ID, `0x` and 64 lower case hex digits.
3. `--amount`: the amount you expect the miner received, in FLOP, the network's token. It is not your deposit and does not include fees. Take it from your own record of the job. The answer shows amounts in raw units: 1 FLOP is 1000000000000000000 raw units, a 1 followed by 18 zeros. It is optional. Leave it out to check the recording without comparing.
4. `--out`: a new folder for the recording. Give the same folder to `--recording`.

This repository does not look up a height or a channel ID for you. They come from your own record of the job. The values shown are one real job on the test network: block 456258, its channel, and a miner payout of 2.975 FLOP. Its recording ships in this repository at `observatory/fixtures/payment-456258-with-channel`.

`npm ci` needs the npm registry or a filled npm cache. `record-payment` asks one node of the test network for the block and sends no transaction. It calls that node, at `wss://testnet.flop.network`, and to no other address, and saves what it read in that folder. `check-payment` reads only that folder and writes nothing.

The answer names where its figures come from. Anything the recorded block does not prove is `UNKNOWN` with its reason in text, and `null` in JSON. It is never shown as 0.

## Read more

To check a payment you do not need the tests. If you change the code, run `npm test` from `observatory/` to build and test, or `npm run check` to typecheck, build and test. See [observatory/CREDITS.md](observatory/CREDITS.md) for contributor credits.

[observatory/README.md](observatory/README.md) explains each line of the answer, and the package's other commands.

[Payment evidence and open questions](docs/payment-evidence-and-open-questions.md)

[What a saved evidence file can say](docs/retry-before-another-payment.md)

[Saved payment records and retries](docs/saved-payment-records.md)

[Which jobs finished](docs/job-reconciliation.md)

You need these only to compare versions of the testnet software. For testnet runtime 1014047 metadata changes, settlement amounts, and observed fees, see [Runtime 1014047](observatory/README.md#runtime-1014047). To reproduce the runtime 1014049 figures from the saved recordings, see [Replay the runtime 1014049 note](observatory/README.md#replay-the-runtime-1014049-note).

If you use a coding agent, point it at [AGENTS.md](AGENTS.md).

## License

MIT. See [LICENSE](LICENSE).
