# Which jobs finished

This check reads one saved file on your machine.
It does not use the network, a key, or a signature.
It does not send a payment.

## Command

From `observatory/`, after `npm run build`:

```sh
node scripts/reconcile-jobs.mjs --file saved.json
```

`--file` reads one `job-reconciliation/1` file.
The file has `v` and `jobs`.
Each job has `id`, `origin`, and `events`.
A job may also have `finality`.
`origin` is `observed` or `asserted`.
The command prints one JSON report.
A file it cannot read exits 2 and names no payee.

```sh
node scripts/reconcile-jobs.mjs --cases stated.json --out out
```

`--cases` reads one `job-cases/1` file.
`--out` is the local directory that receives the written files.
Each example writes one `job-case/1` JSON file, one short card, and one `job-replay/1` file.
The command accepts `--file` alone, or `--cases` together with `--out`.
It accepts no other flag.

A job reports a payee, a paid amount, a finished result, or a settled terminal only when `finality` is `fixture_trusted`.
Missing finality returns UNKNOWN for those fields.
`RPC_REPORTED` returns UNKNOWN for those fields.
Unknown is never written as 0.
Asserted evidence does not finish a job and does not name a payee.
The result does not grant a new paid request.
Retry permission is not inferred.
Exit 0 is the process status.
Read the JSON.
Exit 0 is not permission to pay.
