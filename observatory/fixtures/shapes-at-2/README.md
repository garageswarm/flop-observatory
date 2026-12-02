# Files of the decoder-shape@2 days

These are the files as they stood before they were written again at decoder-shape@3.
SHA256SUMS holds their sha256. It also lists `session-rerun-results.json`, which is not here (below), so
`shasum -a 256 -c SHA256SUMS` reports it missing. `shasum -a 256 -c --ignore-missing SHA256SUMS` checks the two that are.

- `tzkv-runtime-1014014.json`, `tzkv-runtime-1014020.json`: `observatory/shapes/<file>`, the two
  reviewed shape files at decoder-shape@2, whose sha256 were the shapeSha256 of the two REVIEWED
  lines then. test/shape-at-2.test.ts, not in this repository, holds that every reader of a shape refuses them.
- `session-rerun-results.json`: the result record of a session rerun, as the fill wrote it with
  decoder-shape@2. The file is not published yet. test/rerun-results.test.ts, not in this repository, holds that the fill run
  again changed nothing else in it.
