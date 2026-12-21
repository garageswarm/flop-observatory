# FLOP Observatory

This tool checks recorded payment evidence on the FLOP test network (testnet). If your inference failed, it can help you read a recorded payment, but it cannot tell you why the inference failed or whether the miner delivered the work.

A buyer's deposit is held in escrow in a compute channel. The tool reads a settlement block to show who paid, what payment the node reported and which costs can be identified. It holds no key, signs nothing and spends nothing. A missing fact stays UNKNOWN, not zero.

## What you need to check your own payment

Find these two values in your job's settlement record:

- The testnet block number where the channel settled (a decimal number).
- The channel ID (0x followed by 64 lowercase hex digits).

If your payment tool supplied a `justweight-receipt/1` file, look for `flopSettlement.settledBlock` and `flopSettlement.channelId`. If either is missing or the block is null, ask the service that ran the job for both settlement details. This checker cannot look them up from an inference request ID or wallet address.

If you have no settlement record, try the saved examples below instead; do not substitute their identifiers for your own.

## Try the saved examples offline

You need Node.js 22.18 or later and npm. Get the repository using its Code button (clone or Download ZIP). Open a terminal in the repository's `observatory` folder.

Run these three commands:

```sh
npm ci
npm run build
node dist/cli.js self-check
```

Installation needs the npm registry or a filled npm cache; the self-check itself is offline. It prints PASS when both shipped payment examples match, not when a live inference service is working.

To see the answer for one saved example, run `node dist/cli.js check-payment --recording fixtures/payment-456258-with-channel --channel 0xb9cf90c5cbe33c93aa50e8d97bb270efb78a38e130cfa8ff4095f572aea7f6ba --amount 2.975 --format human`. Native FLOP amounts appear beside their exact raw integers.

For options, run `node dist/cli.js check-payment --help` from the same folder. Flags take a space before their value, not an equals sign. The build does not put a command on your PATH.

## Testnet and devnet

Testnet is the network used by the payment checker. Devnet is a separate development network; saved devnet status and escrow views are not checks of your testnet payment. The separate live reader (live-bin.js) defaults to devnet but accepts testnet; the static page builder (live-page-bin.js) defaults to testnet. The generic recorder (record-bin.js) still defaults to devnet, unlike record-payment, which reads testnet. See [observatory/README.md](observatory/README.md) for those separate commands.
When starting the next quickstart from the repository root, use its `cd observatory` line; skip it if you are already there.

## Check your own job

If you have a job of your own, run these commands in order:

```sh
cd observatory
npm ci
npm run build
node dist/cli.js record-payment --height 456258 --channel 0xb9cf90c5cbe33c93aa50e8d97bb270efb78a38e130cfa8ff4095f572aea7f6ba --out job-456258 --voucher yes
node dist/cli.js check-payment --recording job-456258 --channel 0xb9cf90c5cbe33c93aa50e8d97bb270efb78a38e130cfa8ff4095f572aea7f6ba --amount 2.975 --format text
```

The `--voucher yes` flag includes voucher storage reads for voucher evidence.

Put in your own values:

1. `--height`: the block height where your channel was settled.
2. `--channel`: your 32 byte channel ID, `0x` and 64 lower case hex digits.
3. `--amount`: the miner payout you expect, in FLOP, the network's token. The answer shows amounts in raw units: 1 FLOP is 1000000000000000000 raw units, a 1 followed by 18 zeros. It is optional. Leave it out to check the recording without comparing.
4. `--out`: a new folder for the recording. Give the same folder to `--recording`.

This repository does not look up a height or a channel ID for you. They come from your own record of the job. The values shown are one real job on the test network: block 456258, its channel, and a miner payout of 2.975 FLOP. Its recording ships in this repository at `observatory/fixtures/payment-456258-with-channel`.

`npm ci` needs the npm registry or a filled npm cache. `record-payment` makes read only calls to one node of the test network, at `wss://testnet.flop.network`, and to no other address, and saves what it read in that folder. `check-payment` reads only that folder and writes nothing.

The answer names where its figures come from. Anything the recorded block does not prove stays `UNKNOWN`, with its reason. It is never shown as 0.

## Read more

From `observatory/`, run `npm test` to build and test, or `npm run check` to typecheck, build and test. See [observatory/CREDITS.md](observatory/CREDITS.md) for contributor credits.

[observatory/README.md](observatory/README.md) explains each line of the answer, and the package's other commands.

[Payment evidence and open questions](docs/payment-evidence-and-open-questions.md)

[Retry only after reconciliation](docs/retry-before-another-payment.md)

[Which jobs finished](docs/job-reconciliation.md)

For testnet runtime 1014047 metadata changes, settlement amounts, and observed fees, see [Runtime 1014047](observatory/README.md#runtime-1014047). To reproduce the runtime 1014049 figures from the saved recordings, see [Replay the runtime 1014049 note](observatory/README.md#replay-the-runtime-1014049-note).

If you use a coding agent, point it at [AGENTS.md](AGENTS.md).

## License

MIT. See [LICENSE](LICENSE).
