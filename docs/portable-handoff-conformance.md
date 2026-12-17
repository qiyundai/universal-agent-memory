# Portable witness handoff conformance

The `portable-handoff-conformance-v1.zip` archive contains signed handoff cases, a versioned manifest, and the public issuer and witness keys for the cases. Treat `pins.json` as a separate trusted input for this test. Use independently configured trust anchors for your own issuer and witness rosters.

## Run the archive

Generate it from the repository with `npm run test:portable-handoff-conformance` or download `portable-handoff-conformance-v1.zip` under Artifacts on a successful Core CI run. GitHub artifact downloads require a signed-in account with repository read access. [GitHub artifact downloads](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/download-workflow-artifacts)

Extract the archive. The bundled runner uses Python 3 and the bundled reference verifier uses OpenSSL 3. Both run offline from the extracted folder.

```sh
python3 run.py
```

On Windows use `python` if that is the name of your Python executable. Pass `--verifier-arg=--openssl --verifier-arg=/path/to/openssl` to select an OpenSSL executable for the reference verifier. To inspect one case, run `python3 verify.py pins.json valid.json`.

## Run your verifier

```sh
python3 run.py --verifier-command /path/to/verifier
```

Use `--verifier-arg=VALUE` for each fixed argument to your command. The runner also appends two positional arguments, the trusted `pins.json` path and the case JSON path. Your verifier writes one JSON object to stdout. The runner checks the exit code and decision for every case, and checks the snapshot digest and record count on acceptance.

| Result | Exit code | Output |
|---|---|---|
| Accepted | 0 | `{"accepted":true,"snapshot":"<lowercase SHA-256 hex>","records":4}` |
| Rejected | 1 | `{"accepted":false}` with an optional reason |
| Verifier unavailable or invalid input path | 2 | A verifier error. The runner reports the case as failed. |

`suite.json` lists the cases and their expected decisions. The cases cover page reordering and replay, distinct composed and decomposed Unicode IDs, a conflict split across pages, an omitted page, signed noncanonical JSON, a substituted signature, duplicate approvals, wrong-role replay, insufficient approvals and a transition outside the pinned epochs. The [wire formats and quorum rules](https://github.com/qiyundai/universal-agent-memory/pull/40/files) are documented in `docs/portability.md`.

## Check correction behavior in a receiver

The offline cases exercise signature, canonical encoding, merge and policy verification. To exercise a receiver's live copy and recall behavior, run the staged handoff trial from a prepared UAM checkout with your implementation as the adapter.

```sh
npm ci
npm run test:portable-staged-witness-handoff -- --adapter-command /path/to/adapter
```

The trial supplies a disposable publisher, test credentials and witness rosters. It imports a version-scoped Markdown workaround, transfers the witness state in pages, and checks stale-copy rejection and a fresh read after the next correction.

For an operational pilot record the independent store and build, a completed import before any edit, and two separate corrections of the same record. For each correction keep the issuer-signed revision and a fresh, timestamped receiver receipt identifying the withheld revision, the new commitment and the version applicability used on recall. Bind each receipt to a nonce and to a key controlled by that operator. Share opaque identifiers and commitments when the Markdown is private. The operator's deployment and repeated correction receipts are the evidence of production use.
