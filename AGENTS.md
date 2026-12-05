# AGENTS.md

Read this before you change anything in this repository.

## What this is

1. FLOP Observatory is a TypeScript package. All of it is in `observatory/`. It holds no key, signs nothing and spends nothing.
2. `record-payment` reads one block from a node of the FLOP test network (testnet) and writes what it read to one local folder, and nothing else. `check-payment` checks a channel's payment from that folder, offline, and writes nothing.
3. Other commands read saved views of the FLOP development network (devnet), such as its status and its escrow accounts. They are not about a payment.

## Where the truth lives

Every path here is inside `observatory/`.

1. `RULES.md` is the spec. Code and tests follow it.
2. `PAYMENT-JSON.md` gives the JSON answer of `check-payment`, key by key.
3. `PAYMENT-REFUSALS.md` lists every refusal and every `UNKNOWN` reason that `check-payment` and `record-payment` print, with the exit codes.
4. `src/` is the code. `src/cli.ts` is the command line.

The guide for people is the root `README.md`, outside `observatory/`. The longer command notes are `observatory/README.md`.

## Build and test

In `observatory/`, with Node.js 22.18 or later and npm:

```sh
npm ci
npm test
npm run check
```

`npm ci` needs the npm registry or a filled npm cache. Everything after it runs offline. `npm test` builds `dist/` first and then runs the offline tests (`npm run test:only` runs the tests without rebuilding, after `npm run build`). `npm run check` runs the type check and `npm test` (building once). Run it before you call a change done.

Do not run a command that calls a node: `record-payment`, `node dist/live-bin.js` or `node dist/record-bin.js`. After the install, the offline check is `npm run check`.

## Large files: open one by name

`fixtures/` holds the saved chain answers the tests read, and many of them are large. Do not bulk read, list recursively or grep `fixtures/`. Do not read or grep any tape file, whatever its name. A tape is a saved list of requests and their answers, such as a `tape.jsonl` file. Open only the one fixture the change's own test names, and no other.

## What a change must carry

1. A test, in `test/` and named `*.test.ts`, that fails without the change.
2. No network in tests. `test/setup.ts` blocks every way out, the network and child processes included, and fails a test file on any attempt. A test that provokes a refusal on purpose asserts it and then calls `resetAttempts()`. Do not weaken that file.
3. Unknown stays unknown. A value that could not be read is `null` in JSON or `UNKNOWN` with its reason in text. It is never `0`.

## Out of scope

No key, no wallet, no signing, no spend, no transaction. Do not add any of them. Do not add a network address: `record-payment` calls only `wss://testnet.flop.network`.
