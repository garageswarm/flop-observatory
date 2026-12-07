# FLOP Observatory

A read only checker for payments on the FLOP test network (its short name is testnet). On FLOP, a buyer pays for compute work through a channel: the buyer's deposit is held in escrow, and the miner's pay and the fees come out of it when the channel is settled. You give this checker the block where your channel was settled and the channel's ID. It reads that block from a node of the test network, saves what it read on your disk, and tells you who paid, what it cost, and what the block cannot prove.

It is for a buyer or a miner on the FLOP test network who wants to check one payment from the chain's own records. It holds no key, signs nothing and spends nothing.

It also holds read only views of saved data from the FLOP development network (its short name is devnet), such as the network's status and its escrow accounts. [observatory/README.md](observatory/README.md) covers those views, which are not about a payment.

## Get it on disk

You need Node.js 22.18 or later and npm. If you do not have them, install Node.js 22.18 or later from the Node.js project's own website, which installs npm with it.

On this repository's page, the Code button shows the address to clone with git, and offers Download ZIP. Use either one to get the repository on disk.

Start each quickstart from the repository root; if you are already in `observatory`, skip the `cd observatory` line. Give flags as `--flag value`, with a space rather than `=`. After building, run `node dist/cli.js --help` from `observatory/` to list commands, or `node dist/cli.js check-payment --help` for a command's options; the build does not put `flop-observatory` on your PATH.

From the root of a fresh clone, run `cd observatory && npm ci && npm run build && node dist/cli.js self-check` to check your setup. The self-check runs offline and prints `PASS` when both saved payment receipts match.

## Try it on a saved example

If you have no job of your own, do not invent a height or a channel. Run this saved example as written. It checks the recording of one real job on the test network, block 456258, which ships in this repository, and the answer names that job's buyer, miner, gross settlement and fees. Only `npm ci` needs the npm registry or a filled npm cache.

```sh
cd observatory
npm ci
npm run build
node dist/cli.js check-payment --recording fixtures/payment-456258-with-channel --channel 0xb9cf90c5cbe33c93aa50e8d97bb270efb78a38e130cfa8ff4095f572aea7f6ba --amount 2.975 --format text
```

Use `--format human` instead of `--format text` to show native FLOP amounts as decimals beside their exact raw integers.

A second saved example is block 318078: `node dist/cli.js check-payment --recording fixtures/payment-318078 --channel 0xf7baf1ba6dbcedc32cf3a67e370c2260d295bc2a59539487811065c52f638179 --amount 0.085 --format text`. Block 318078 prints the buyer, the miner, and the match as `UNKNOWN`, each with a reason. It still prints the reported miner amount and the fees. That is what an unknown looks like.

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

For testnet runtime 1014047 metadata changes, settlement amounts, and observed fees, see [Runtime 1014047](observatory/README.md#runtime-1014047).

If you use a coding agent, point it at [AGENTS.md](AGENTS.md).

## License

MIT. See [LICENSE](LICENSE).
