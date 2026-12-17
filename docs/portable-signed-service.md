# Run signed correction services

The signed host runs separately from the UAM Worker. The issuer serves revision metadata from its copy database. A local command reads a source Markdown note, preserves its text and assigns a stable signed copy ID. A separate witness persists issuer-signed checkpoints and answers nonce-bound revision challenges. Both services bind to loopback. Use an HTTPS reverse proxy for remote readers and checkpoint senders.

For a local first pass, [review copied Markdown](./portable-copy-review.md) against a source edit and check for missing linked files using only Python.

## Can a retry teach the next agent?

After `npm ci`, `npm run build` and `npm ci --prefix integrations/mcp-memory --ignore-scripts`, run `node integrations/mcp-memory/outcome-trial.mjs`. CI uses scripted choices to check the signed delivery path, including a second change to v2 and a rollback to the original field. Add `--live-agent` to run four fresh sessions with an authenticated Claude CLI. This uses the configured account and sends synthetic task data to the model. Results go to `.generated/outcome-*/evidence.json`.

The first session searches plain Markdown copied into an MCP memory graph and tries a dispatch lookup and a Friday room preview. A host records failures and recoveries. The trial applies proposed exceptions only in a disposable vault and refreshes the graph twice. Three new sessions get identical tasks with the untouched graph, the untouched graph plus a note of raw tool results, or the corrected graph. Each gets new confirmation codes. Compare first attempts, whether search returned the journal before each attempt, and whether the original choices survived for v1 and Design. The pass condition checks the corrected copy against the untouched copy. A tie with the journal counts as **no demonstrated advantage over logging**.

The experiment requires a trusted host to provide a complete operation context, exact public choices, hashes of notes returned before the failure, and a safe read-only check. The proposer looks for a unique literal mention, repeats both checks twice, and appends an observation scoped to the tested context. For subsequent retries, the host must retain the proposal state and actual revision after a confirmed write. Only an exact match of that revision and body allows the proposer to replace or retire the previous exception in the same scope. Missing history or a human edit requires review. A match cannot establish that the note caused a failure. Paraphrases, private arguments and actions with side effects are outside this trial. The proposer makes no writes and must never replay a real booking or other consequential action.

## Issuer

Install the repository dependencies with `npm ci`. Configuration paths resolve relative to the JSON file. `UAM_SOURCE_TOKEN` needs read access to the source space. Allocate a separate bearer and stable subscription principal to each issuer reader.

```json
{
  "role": "issuer",
  "port": 8040,
  "database": "issuer.sqlite",
  "source": {"endpoint": "https://uam.quietatlas.io/mcp", "spaceId": "your-source-space-id", "tokenEnv": "UAM_SOURCE_TOKEN"},
  "issuer": "your-pilot-issuer",
  "signingKeyFile": "issuer.pem",
  "readers": [{"tokenEnv": "UAM_ISSUER_READER", "principal": "pilot-receiver"}]
}
```

Use an Ed25519 private key for `issuer.pem` and give its public key to the receiver and witness operators through your existing trust channel. Use a separate config for `serve` with `signingKeyFile` omitted and the same source and database fields. Keep the signing key in the local publish process.

```sh
node scripts/portable-signed-host.mjs serve issuer-read.json
node scripts/portable-signed-host.mjs publish issuer.json SOURCE_RECORD_ID
```

The server prints its role and loopback URL when listening. The publish command returns `record_id`, `revision`, `bundle`, and `checkpoint`. Publish again after editing the source. The same source keeps its signed copy ID, and a retry with unchanged content and source revision returns the current revision. Give the `bundle` to the intended receiver and send the `checkpoint` to its witnesses.

The issuer accepts authenticated JSON POSTs to `/check`, `/watch`, and `/changes`. The routes serve revision status, scoped subscription membership, and change metadata using the [portable protocol fields](./portability.md). The issuer uses its source credential to revalidate the source receipts before marking a copy available.

To let a reader fetch replacements automatically, set `bundleRecordIds` on that reader's issuer configuration to the exact signed copy IDs returned by the publish command. Existing reader entries without that setting retain metadata access. The issuer stores the signed replacement when the local publish command runs. The serving process reads that signed envelope from its database using the authorized copy ID.

### Recognize earlier copies on a new installation

Enable this only for material whose earlier versions may be recognized by the authorized reader. Set `"retainMarkdownHistory": true` on the top level of the signing configuration for both the first publication and subsequent updates. The issuer writes the current signed bundle and a signed list of prior fingerprints in one transaction. The serving process still runs without the signing key.

Add `historyRecordIds` to a reader in the serving configuration. Every listed ID must also appear in that reader's `bundleRecordIds`.

```json
{
  "tokenEnv": "UAM_ISSUER_READER",
  "principal": "pilot-receiver",
  "bundleRecordIds": ["published-copy-id"],
  "historyRecordIds": ["published-copy-id"]
}
```

The reader can now use `--issuer-history` on the [graph connector or search server](../integrations/mcp-memory/README.md#recover-missing-copy-history). No earlier import file is needed for a retained version. A current signed import is still required. Granting bundle access alone never enables history reads.

**Privacy.** Retention and sharing are separate opt-ins. The issuer and authorized readers see unsalted SHA-256 fingerprints of exact and portable text. They can test guesses about earlier wording offline and recognize identical bodies across notes. Treat these fingerprints as sensitive, especially for short or predictable text. Keep history disabled across incompatible access boundaries. Withdrawing the grant prevents future downloads. It cannot erase matches already learned by a reader.

**Wire format.** An authenticated `POST /history` carries a `records` array of 1–16 distinct current heads, each with `record_id`, `revision` and `commitment`. No local graph text, search query or candidate fingerprint is required. The issuer rechecks the source and the grants. The response field `histories` is null if any record is unavailable or unauthorized. Otherwise it contains ordered envelopes with unpadded base64url `payload` and `signature`.

Each Ed25519 signature covers the ASCII string `uam-markdown-history-v1.` followed by the encoded payload. The compact UTF-8 JSON payload has ordered fields `version` (1), `issuer`, `record_id`, `revision`, `commitment` and `prior`. Each prior entry is an array of three values in order, the older publication revision, exact digest and portable digest. Both digests use lowercase hexadecimal. Portable matching uses the connector's whole-body text rules. Entries are strictly increasing and exclude the current revision. The receiver checks each signature and binds the envelope to the live approved copy before learning the batch. Witnesses attest to the current copy. The issuer is trusted for the historical mappings.

**Retention.** The boolean setting keeps the last 256 prior signed publications since enabling retention. Skipped source revisions, pre-enrollment copies, discarded history and edits can remain unknown. Enabling retention today starts at the next signed publication. Publishing a record with retention off clears that issuer's history for the record. Keep settings consistent across publishers. Readers keep keyed fingerprints for known versions in the sidecar and download history once per new commitment. Search still verifies the current selection on every call.

### Longer histories

For an extended window, set `"retainMarkdownHistory": "paged"` on every signer. Add the published ID to `pagedHistoryRecordIds` on the same reader that already has it in `historyRecordIds` and `bundleRecordIds`. Upgrade the serving process and receivers first. A reader without the additional grant cannot fetch a paged manifest or its pages. An older receiver will reject a version 2 manifest. Keep the same `--issuer-history` option on the new receiver.

The issuer seals each 64 prior publications into an immutable page and keeps at most 16 full pages plus 0–63 newer entries. At publication 300, continuous enrollment from the first publication covers revisions 1–299. At publication 1,089, the first page expires and a new installation can recognize revisions 65–1,088. Changing modes on publication carries forward only retained entries. Switching back to true discards all but the latest 256. Switching off removes all publisher history for that record. A change to retention on an unchanged head does not invalidate a reader's existing local cache.

Version 2 uses the signature prefix `uam-markdown-history-v2.` and the same ordered fields as version 1 followed by `pages`. Each reference is `[firstRevision,lastRevision,digest]`. Ranges increase without overlap before the inline `prior` entries. The digest is the lowercase hexadecimal SHA-256 of the ASCII prefix `uam-markdown-page-v1.` followed by the compact JSON array of 64 prior entries. Revision numbers are positive safe integers. Gaps are allowed.

For missing pages, send authenticated `POST /history-pages` with a `records` array of distinct current heads. Add a `digests` array of 1–16 distinct page digests to each head. Request at most 100 pages total. The server checks current publication, source availability, reader grants and membership in that manifest. The response field `pages` is null on denial or unavailability. Otherwise it contains one array per digest in request order, flattened across records. The receiver checks the signed ranges, body hashes and row ordering. It saves new matches and keyed page receipts only after the entire recall succeeds. During an interrupted download the running connector can hold verified pages in memory for retry. It checks the new signed manifest and revalidates matching pages before reuse. Only pages in the current selection can survive that check, at most 1,600. Closing the connector discards unfinished work. A later signed head can reuse unchanged pages. The issuer learns which pages the reader requested.

The receiver sends up to eight history requests at once and waits for all of them to settle before starting another group. All manifests must verify before page requests start. An unavailable or malformed response blocks the next group. After downloading new history the receiver checks the entire selection again at the issuer and at the source before saving any matches. Unchanged cached commitments still undergo the initial live checks. This detects edits during a long transfer. It cannot prevent changes after the final checks.

Run `node integrations/mcp-memory/history-window-trial.mjs --slow` to exercise 100 signed imports, 1,600 synthetic pages, the local source worker, a receipt relay, a revision witness and graph search. The cold phase adds three seconds per history response. Other phases test an incomplete grant, a delayed retry after a service error, withdrawal at the issuer, and a source edit during transfer. The trial counts source requests. The separate 64-record destination trial enforces the shared quota.

Run `node integrations/mcp-memory/history-trial.mjs` after building the worker and installing the graph connector dependencies. It publishes 321 revisions locally, tests denial and corrupted replies, then checks cold recovery, restart, a correction and a page rollover. Add `--live-agent` for two fresh Claude Code sessions using the search tool and synthetic notes.

## Witness

Use a separate Ed25519 private key and database for each witness. Pin the issuer name and public key. Give the read token to the receiver and the checkpoint token to the authorized checkpoint sender.

```json
{
  "role": "witness",
  "port": 8041,
  "database": "witness.sqlite",
  "signingKeyFile": "witness.pem",
  "issuers": {"your-pilot-issuer": "issuer-public.pem"},
  "readTokenEnv": "UAM_WITNESS_READER",
  "checkpointTokenEnv": "UAM_WITNESS_WRITER"
}
```

```sh
node scripts/portable-signed-host.mjs serve witness.json
```

POST the publish result's `checkpoint` object as JSON to `/checkpoint` with the writer token. The response's `accepted` is the number of newly retained records. A replay can return zero once the revisions are retained. The receiver sends a JSON challenge to `/check` with the reader token and verifies the reply against the pinned witness public key.

### Compare conflicting checkpoints across witnesses

Three of four witnesses can agree on a note while the fourth holds a different, equally signed version. A receiver can accept the majority version until the witnesses learn about the other signature. To compare them, add an optional `"exchangeTokenEnv": "UAM_WITNESS_EXCHANGE"` to each participating witness configuration and restart it. Use a distinct token per witness, separate from the read and checkpoint tokens. This enables proof retention for incoming checkpoints. To cover earlier publications, replay their original signed checkpoints through the regular writer route.

The exchange operator needs the issuer **public** key, each witness public key and its exchange token. The exchange grant allows revision checks, checkpoint evidence reads and submission of verified conflicts across that witness's configured issuers. It cannot post ordinary checkpoints. Grant it only to an operator authorized for those records. The command’s selection limits which records it requests and forwards.

Save an exchange configuration in `exchange.json` and use the signed copy IDs from publication.

```json
{
  "role": "exchange",
  "issuer": "your-pilot-issuer",
  "publicKeyFile": "issuer-public.pem",
  "recordIds": ["signed-copy-id"],
  "witnesses": [
    { "endpoint": "https://first.example", "publicKeyFile": "first.pem", "tokenEnv": "FIRST_EXCHANGE" },
    { "endpoint": "https://second.example", "publicKeyFile": "second.pem", "tokenEnv": "SECOND_EXCHANGE" }
  ]
}
```

```sh
node scripts/portable-signed-host.mjs exchange exchange.json
```

Each run checks up to 100 selected copies at 2 to 16 fixed witnesses using signed nonce challenges. Supply distinct HTTPS origins or loopback HTTP origins. The command requests issuer-signed checkpoints only for a disagreement or a reported conflict that another witness might still need. It forwards a pair only when the same issuer key signed different commitments for the same record at the same revision. The destination verifies both signatures and all claimed rows before committing any conflict. A report from a single witness without the underlying signatures cannot create a conflict on another witness.

A signed batch can be exchanged only if the selection covers every record in the envelope. Exchanging a pair updates only disputed rows. A witness keeps at most two commitments per record at its current revision and stores each shared envelope once. A higher revision releases obsolete references. Historical conflicts cannot rewind newer copies. The exchanged proofs contain identifiers, revisions, commitments and signatures. They omit the Markdown.

The command checks signed witness responses again after submissions. Exit code 2 means a peer was unreachable or a disagreement remains unresolved. Repeat the command after restoring access or providing the missing evidence. Exit code 0 means the comparison completed, including when all witnesses have recorded a conflict. Inspect `disputes` for affected records. A disputed revision stays unavailable once it loses its required approvals. Publish a new, higher revision through the normal correction workflow to recover. The command compares evidence and cannot determine which text is true or detect a fork that no participating witness observed.

For ongoing comparison, run `node scripts/portable-signed-host.mjs follow exchange.json`. It checks immediately, then waits `pollIntervalMs` between completed comparisons (default 60000, minimum 1000). It prints the first result and changes to that result. A witness that lost its database can learn a conflict from peers that retained the signed pair. A split can remain visible between comparisons.

### Implementing a witness in another client

Use JSON POSTs with the exchange bearer token. Each request includes `issuer`, `issuer_key` and the selected `record_ids`. A claim identifies a `record_id` and its positive integer `revision`. A report contains `claims` and exactly two issuer-signed `checkpoints`. Keep each batch request and response within 512 KiB of UTF-8 JSON.

| Route | Additional request fields | JSON response |
| --- | --- | --- |
| `/evidence` | `record_id`, `revision` | Array of zero to two signed envelopes |
| `/evidence-batch` | `claims` for 1 to 100 distinct selected IDs | `processed` and `checkpoints` |
| `/conflict` | `claims`, `checkpoints` | `accepted` count of changed records |
| `/conflict-batch` | `reports` with up to 100 claims in total | `accepted` array in report order |

Read each evidence page from one snapshot. Return the number of consecutive claims processed from the start, including those without evidence. Send each distinct signed envelope once per page. Stop before a claim whose complete evidence would exceed the budget. The caller requests the remaining suffix and rejects a zero or out-of-range count.

Verify every report independently. Reject an entire pair if any claim fails verification, including when either checkpoint contains an unselected sibling. In a well-formed batch use `null` for a rejected report and `0` for a valid replay that changes nothing. Commit the valid reports in one transaction. Malformed request bodies fail as a whole. A storage failure rolls back the page.

The exchange uses the single routes for one claim or one report and falls back to them on HTTP 404 from the corresponding batch route. Other failures leave reconciliation to the signed checks and the next comparison. The `proofRequests` and `submissions` counters include page requests and compatibility probes. They exclude status checks. When all disagreements are already covered, only the initial signed checks run.

## Follow source edits

Add `publication` to the issuer signing configuration to follow the source change feed. Select the original source record IDs and configure the witness write URLs and token environment variables. Keep the issuer read service running separately and retain the signed copy IDs in its `bundleRecordIds` grants.

```json
{
  "publication": {
    "stateFile": "publication.sqlite",
    "sourceRecordIds": ["selected-source-record-id"],
    "pollIntervalMs": 2000,
    "witnesses": [{"endpoint": "https://witness.example/checkpoint", "tokenEnv": "UAM_WITNESS_WRITER"}]
  }
}
```

```sh
node scripts/portable-signed-host.mjs follow issuer.json
```

The follower queues configured records at startup and then consumes revision notices from `read_memory_changes`. It saves its position and pending work in `stateFile`, resolved relative to the configuration file. If the source reports that its cursor expired, the follower captures a new feed position and requeues the configured records. It publishes selected Markdown and sends its stored signed checkpoint to each configured witness. Restart with the same state file to resume delivery.

The follower requests selected change notices in groups of up to 256 record IDs and keeps each group's cursor in the publication database. It can read up to eight groups in one authenticated tool call, within the same per-cycle page budget. It advances a scoped cursor only after the source confirms the exact selection. Sources that lack grouped reads use individual filtered calls when available. Sources with the older unfiltered response format use the separate space-wide cursor. Each path keeps the existing per-note verification before signing.

When every group has finished reading through the same checkpoint, one confirmed read at that checkpoint completes the quiet poll. If the source head moves or a group has an unfinished page range, the follower tracks progress separately for each group within its usual page budget.

When following multiple records, the follower requests the latest notice per changed record in each frozen range. One heavily edited record then contributes one notice for that range. The follower accepts chronological history from older sources. If an older grouped source rejects the optional mode, the follower can retry the same selection and bounds without it. The follower verifies the current body before signing a replacement.

The follower records delivery acknowledgments by witness URL and checkpoint and reuses them after restart. To check that a witness still has those checkpoints, add an `audit` entry to its publication destination with the full `/check` URL, reader token environment variable, and pinned Ed25519 public key file.

```json
{
  "endpoint": "https://witness.example/checkpoint",
  "tokenEnv": "UAM_WITNESS_WRITER",
  "audit": {
    "endpoint": "https://witness.example/check",
    "tokenEnv": "UAM_WITNESS_READER",
    "publicKeyFile": "witness-public.pem"
  }
}
```

`publication.witnessAuditIntervalMs` defaults to 60000. Each cycle checks up to 100 due copy IDs per audited witness. The follower verifies a fresh content-bound v2 response from the fixed-roster witness with its pinned key. If the response proves that a checkpoint is missing or behind, it queues the stored checkpoint for that witness. A witness that already has the current revision receives no replay. A same-revision conflict remains for the receiver's witness policy to handle. A destination without an audit entry keeps delivery acknowledgments until the source changes.

The follower can deliver up to 100 pending checkpoint rows to a witness in a single signed request. It persists the exact envelope before sending it. On an interrupted request it retries the same envelope and records delivery only for members whose stored checkpoints still match. Removing a source record from the selection discards any staged batch that includes it. The witness's `accepted` count covers the request as a whole. Current retention is verified through its signed audit response.

When a checkpoint request gets HTTP 429 or 503, the follower stores the retry deadline for that writer endpoint. It accepts `Retry-After` as a delay in seconds or an HTTP date and keeps the deadline across restart. An absent or invalid value uses a five-second delay. A due or past deadline waits at least one second. Other witnesses continue delivery during the pause. [HTTP Retry-After](https://www.rfc-editor.org/rfc/rfc9110.html#name-retry-after)

The hosted follower applies the same retry rules to source HTTP 429 and 503 responses. Its feed reader and publication workers share one deadline in the issuer database, bound to the configured source endpoint and space. New source requests pause until that deadline across restart. Requests already in flight can finish, and ready checkpoints can still reach witnesses.

The follower records dispatch order in its publication database. Attempted notes move behind waiting notes, and an unavailable note stays pending. A new edit to a pending note preserves its place and invalidates any reservation for the earlier generation. Processes using the same publication state share those reservations. If one process disappears, another can reclaim its work after the two-minute lease. Only a result for the currently reserved generation can complete publication.

When the incremental feed reports an edit to a previously published note, the follower alternates that work with ordinary pending work. Each queue keeps its own dispatch order, and the next turn survives restart. A source pause preserves the correction's priority. A matching publication or an attempt completed without a source pause clears it.

Use `reconcile` in place of `follow` to run one cycle and print its progress as JSON. The source side reads up to eight feed pages before processing queued publications. Up to four workers verify batches of up to sixteen notes each. Each note retains its own source receipt, revision, and checkpoint. Witness delivery starts with any checkpoints already saved in SQLite while source reads are pending. While new checkpoints arrive, the writer can wait up to 40 ms to group them before sending. Use `follow` for continued processing as source edits arrive.

If the source rejects a body batch with HTTP 413, the follower retries the same notes in smaller groups. Each smaller group gets its own verification. Authorization failures and source cooldowns retain their usual handling.

When a source supports body digests, the follower fetches the Markdown once and checks the captured revision, content digest, and cursor in a separate metadata request. The existing pre-signing source check still runs. Older sources continue through the two-body verification path.

The UAM source stores computed digests so that later metadata checks can avoid loading unchanged Markdown. Changes to any field covered by a digest invalidate it in the same database write. The source computes a fresh digest on demand. Logical backups omit this derived cache, so the first checks after a restore refill it.

On retry, the follower can reuse a body retained in its source-bound SQLite store. The source must confirm its current availability, exact revision, and digest before the follower uses the cached bytes. A changed revision returns a new body and proceeds through the same verification. If an older source omits a body without a digest, the follower fetches the full body before completing historical verification.

Concurrent publication workers can share a digest check or a final metadata check when they use the same source, grant, local state, transport, and witness cursor. The follower waits up to 40 ms for matching checks and sends up to 64 distinct IDs. When a batch yields no publishable notes, ready proofs finish before that worker pulls another batch. The follower verifies the exact requested set and each note receives only its own proof rows. A merged request rejected with HTTP 413 can retry its original smaller checks.

## Install the standalone receiver

Download `portable-signed-receiver` from the Artifacts section of a successful Core CI run. The archive contains the receiver module and its license. The module runs with Node.js 26.14.0, the version used by Core CI. It has no npm dependencies. [GitHub artifact downloads](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/download-workflow-artifacts)

Extract the module to a directory of your choice. Create a data directory owned by the account running the receiver and pass its absolute path as `--store-root`. The absolute `file` in each request selects a database inside that directory. Use the same `file` on later invocations to retain copies and observed revisions.

```sh
node /opt/uam/scripts/portable-signed-interop-receiver.mjs --store-root /var/lib/uam < receiver-request.json
```

Build the request from your own endpoint, grant and public-key configuration. The receiver reads one request on stdin and writes one JSON result on stdout. Keep requests that contain bearer credentials in the receiver host. This example uses one witness. Replace the placeholders with values from your configuration and the issuer's publish result.

```json
{
  "api_version": 1,
  "operation": "import",
  "file": "/var/lib/uam/receipts.sqlite",
  "issuer": {"name": "example-issuer", "endpoint": "https://issuer.example", "bearer": "<issuer read grant>", "public_key": "<issuer key>"},
  "publishers": [{"endpoint": "https://publisher.example/mcp", "space_id": "<space ID>", "bearer": "<publisher read grant>"}],
  "revision_witness": {"endpoint": "https://witness.example/check", "bearer": "<witness read grant>", "public_key": "<witness key>"},
  "record_ids": ["<published record_id>"],
  "bundle": {"payload": "<published bundle.payload>", "signature": "<published bundle.signature>"}
}
```

The public keys use unpadded base64url-encoded Ed25519 SPKI DER. To convert a PEM public key with Node.js, run the following command for each pin.

```sh
node -e 'const pem = require("node:fs").readFileSync(process.argv[1]); console.log(require("node:crypto").createPublicKey(pem).export({format:"der",type:"spki"}).toString("base64url"))' issuer-public.pem
```

On recall, set `operation` to `recall` and omit `bundle`. Keep the record ID and local database path. [Request, quorum and result fields](./portability.md#test-a-signed-receiver-across-two-issuers)

Set `pull` to `true` inside `issuer` to enable automatic replacement on recall. Supply the first signed bundle using `import` to establish the copy in this store. After another publication and witness delivery, repeat `recall` with the same copy ID. The receiver can fetch the new signed bundle from the configured issuer and uses its issuer key, publisher grants and witness policy to verify it before replacing the stored copy.

For a local `@modelcontextprotocol/server-memory` graph, use the [background connector](../integrations/mcp-memory/README.md). It can refresh the graph even when no assistant is running. A client with graph search alone can then read the corrected note. For a collection of mutable plain copies, use [plain Markdown matching](../integrations/mcp-memory/README.md#reconnect-existing-plain-markdown) with a designated entity type. Keep archived originals outside that type. Matching defaults to exact text. Opt in to `--portable-text` at setup to tolerate a leading byte-order mark, uniform LF or CRLF, and one optional final newline. An archive can still be the first search result. For current guidance alone, point the client at a separate graph containing only the selected records. For mixed local and verified results, the [search-only MCP server](../integrations/mcp-memory/README.md#search-a-mixed-graph-without-changing-it) applies client limits after matching and ranking current guidance.

An operator can schedule the same `recall` request for already imported copy IDs to refresh them before an assistant reads them. Use a single writer for each downstream projection and atomically update the requested IDs, including removing unavailable copies. A direct reader of an external snapshot sees the last applied result until its next update. Historical copies can still exist in the destination.

With `pull` enabled, a recall shares issuer status checks across unchanged copies and groups publisher checks by configured authority. Each request checks at most 100 IDs and each returned copy retains its own revision, commitment and source witnesses. Older publishers that lack grouped witness support are checked using their original single-witness requests. New replacements still pass their individual admission checks. Raw downstream reads use no upstream quota. Each scheduled refresh still contacts the authorized services, including when nothing has changed.

The receiver saves HTTP 429 and 503 retry deadlines in its SQLite file. It accepts `Retry-After` dates and delay seconds, with the same defaults as the hosted follower. A pause applies to the configured issuer, witness, or publisher scope that returned it and survives reopen and bearer rotation. The hosted issuer can also report `retry_after_ms` for an unavailable status or an unavailable authorized replacement when its source is paused. Each report carries up to one day of the remaining delay. The receiver saves this delay for that copy and withholds it until live verification can run again. Other eligible copies can still be returned. The recall reports `complete: false` when a pause prevents verification. Keep the same receiver database across scheduled runs.

The standalone receiver checks upstream proofs outside SQLite write transactions. It commits authenticated observations in short writes and checks for concurrent store changes before returning a copy. A conflicting operation can retry once within its original time budget. Enrollment saves the exact requested IDs and membership before contacting the issuer. If the reply is interrupted, the next invocation can repair that enrollment on the same subscription before extending it.

An unchanged pull recall can finish during another copy's update when the receiver confirms its signed copy, associated issuer and witness observations, and publisher sources still agree. It saves the newest authenticated revision for each publisher endpoint, space, and source record. A correction learned through one copy can make another copy of the same source unavailable until the receiver verifies a current replacement. A publisher response that reports a source unavailable during verification can trigger a fresh check. Each returned copy still requires live verification. An older receiver's committed copy write triggers a conservative recheck when it shares the SQLite file with the newer receiver.

The receiver checks these dependencies from the witness request through the final recall. It advances the issuer journal only from the cursor and membership used to request that page. If a concurrent recall already advanced the journal, the receiver continues from the saved cursor. An authenticated issuer response that reports a copy unavailable also triggers a fresh check for an overlapping recall of that copy.

During quiet recall, the receiver can begin live issuer and publisher checks before spare witnesses reply. For each copy undergoing witness checks, the receiver waits for a fresh quorum for the saved copy, a known newer root, or enough replies to rule out a quorum for either. The same matching witnesses must cover a copy's root and all its signed ancestors across request batches. The receiver saves verified replies that arrive during the live checks. Once it has verified the copies it can return, it can cancel remaining requests and report the other copies unavailable with `complete: false` when they lack quorum.

A known newer root lets the receiver request the signed replacement from the issuer. If the same set of witnesses already verified the exact replacement root and every signed ancestor during this recall, the receiver can reuse that quorum. The receiver asks the witnesses again when this quorum does not cover every dependency. The receiver verifies the current issuer and publisher state before saving the replacement and checks that its quorum still agrees before returning it.

If another process writes to the same store while the signed bundle is in flight, the receiver can continue with that reply when the replacement uses only previously watched origins and known source identities. It rechecks the saved predecessor, watch continuity and relevant observations in one transaction. Only this replacement gets a new database snapshot. Enrollment, journal catch-up, live checks and the final validation of the full request still run. New dependencies or a newer observed revision cause a retry. The receiver keeps no bundle cache between recalls.

After the receiver enrolls the replacement's origins and catches up with the journal, an unrelated copy can be committed to the same store during live verification. The receiver checks that the saved copy, watched origins, scope, issuer and publisher observations, and applicable witness evidence still agree before it saves the replacement. It verifies the installed copy and its dependencies again before returning it. A recall that also returns or withholds other requested copies checks their saved state before it can finish across a concurrent write.

A second receiver can also enroll unrelated watched IDs during live verification. The shared store records continuity when it commits an acknowledged watch addition to the same subscription. The new membership must finish draining the journal before another recall can use its saved proof across that addition. Subscription resets and membership changes without a recorded addition require fresh verification.

An unrelated write in the receiving database can coexist with that partial result. Before returning the verified copies, the receiver checks their saved bodies, fresh witness cohorts, and issuer and publisher dependencies. It rechecks the recall if an omitted copy's saved body or root observations changed, or if a requested copy that was absent has since been imported.

Use explicit issuer, witness and publisher HTTPS URLs. Publisher URLs must match the receipt authorities exactly. The receiver verifies TLS certificates and hostnames and refuses redirects. If your services use a private CA, supply its PEM file with `NODE_EXTRA_CA_CERTS` when starting the adapter process. [Node.js certificate configuration](https://nodejs.org/api/cli.html#node_extra_ca_certsfile)

## Verify repeated corrections

`npm run test:portable-signed-service` runs the commands with a disposable publisher. The trial publishes successive revisions of one version-scoped Markdown workaround, restarts the services, and verifies recalls in an independent receiver. The host command provisions fixed rosters through separate witness processes. Epoch handoff tests exercise the witness library's rotation APIs.

`npm run test:portable-signed-service-https` runs the two-correction trial through local HTTPS proxies with a dedicated test CA. It installs the receiver in a clean directory and checks that it can reopen a separate operator-owned database through both corrections. It checks that the receiver withholds copies when the CA is untrusted or an endpoint redirects, and that the redirect destination receives no request. The test requires OpenSSL to generate its local certificates.

Use `npm run test:portable-signed-service-https -- --live-agent claude` to verify the final fresh recall over the HTTPS path with an authenticated Claude Code profile.

Use `npm run test:portable-signed-service-pull` to test two automatic corrections from a single import. Add `-- --live-agent claude` to check the version guidance from a fresh Claude Code session in the same run.

Use `npm run test:portable-signed-service-follow` to test the source follower and the same receiver. The trial interrupts checkpoint delivery, restarts the publisher, and checks that the receiver picks up both corrections after the original import.

Add `-- --operator-receipts` to that trial to capture all three stages with the standalone Python/OpenSSL kit. The test observes both predecessors withheld, recalls the corrected Markdown, verifies the three signed stages offline and rejects an altered receipt. Use `--operator-receipt-kit /path/to/extracted-kit` with this option to run the same checks against a downloaded kit.

Run `node scripts/portable-destination-refresh-trial.mjs` after `npm run build` to check 64 imported copies under a shared 30-request source quota. The trial verifies one issuer-side and one destination-side source request for the unchanged set, exercises an older publisher response, and withholds one edited source while returning its unchanged peers.

Run `node scripts/portable-destination-pacing-trial.mjs` after building to verify persisted cooldowns, independent healthy scopes and recovery after `Retry-After` expires.

Run `node scripts/portable-destination-concurrency-trial.mjs` after building to verify recall from the same SQLite file during a held background proof. The trial checks that an older reply cannot reverse a verified correction and tests recovery after an enrollment reply is interrupted.

Run `node scripts/portable-destination-receipt-concurrency-trial.mjs` after building to verify that unrelated corrections can land while a live proof is pending and that an observed source revision invalidates a stale derived copy even when the correction was installed through another copy.

Run `npm run test:portable-signed-service-follow -- --adapter-command node --adapter-arg /path/to/your-adapter.mjs` to exercise source-driven corrections through your own adapter. The runner supplies disposable credentials and uses the [signed receiver protocol](./portability.md#test-a-signed-receiver-across-two-issuers).

Install the connector dependencies with `npm ci --prefix integrations/mcp-memory --ignore-scripts`. Run `node scripts/portable-signed-service-trial.mjs --https --pull --follow --memory-graph` after building. The trial checks the graph before foreground recall at both corrections, including an interval without witness agreement. Add `--live-agent claude` to run a separate restricted Claude Code session at each of the three revisions. These sessions can search the stock graph only. The trial checks the version guidance and a random verification code from each revision. The client uses a structured response with four string fields. Replace `--memory-graph` with `--plain-copies` to start with an existing Markdown observation, an identical archive and a local edit. This trial starts the connector only after the first source change and checks a late copy of the original after the second correction. Add `--portable-text` to this trial to test a Windows-formatted copy and a late copy with an added final newline.

Run `node scripts/portable-signed-service-trial.mjs --https --pull --follow --plain-copies --portable-text --bounded-search` for the read-only graph trial. It uses a separate Python 3 client over stdio. The graph holds 50 archive hits, an unrelated recipe, a local edit and an imported copy with a local annotation first. Only one entity and one observation may be returned per call. The client tests present and retired wording, local retrieval, an outage and two corrections while the original graph stays byte-identical. The trial also repeats a query on a fresh graph sidecar, checks that missing history and a tampered import cannot return the old text, and restores the match using the original signed import. A further restart checks the recovered link without the import file. Add `--live-agent claude` for fresh sessions using this search server. They may issue multiple searches per revision.

Add `--issuer-history` to the bounded trial to give each agent a fresh graph sidecar, exercise automatic recovery on two graphs with different amounts of history, and repair an existing copy for the stock graph reader. The trial rejects missing, replayed and tampered responses and checks the requests contain only selected heads. Run `node scripts/portable-destination-refresh-trial.mjs --issuer-history` for the 64-copy quota and cache test.

Use `npm run test:portable-signed-service-repair` to replace two acknowledged witness stores at the same endpoints and verify that the quiet follower restores quorum on the same receiving store.

Use `npm run test:portable-signed-batch-delivery` to restore 205 checkpoint rows and test interrupted acknowledgments, durable retry deadlines, and ready delivery during upstream stalls.

Use `npm run test:portable-source-pacing` to check that a Worker rate limit survives a publisher restart, allows a ready checkpoint to deliver during the pause, and leaves pending publications available to resume.

Use `npm run test:portable-publication-capture-reuse` to verify that captured bodies survive a quota pause and reopen. The trial checks which bodies the source returns again and verifies the final signed witness revisions.

Use `npm run test:portable-publication-batch` to verify 192 corrections under a source quota and an edit that arrives during publication. The trial counts body reads, shared metadata checks, and signed witness commitments. The affected note stays pending until it can be published at its current revision. Add `-- --near-limit 192` to exercise Markdown bodies near the record size limit.

Use `npm run test:portable-publication-fairness` to verify delivery past an unavailable queue prefix and check reservation expiry and stale results across concurrent runs.

Use `npm run test:portable-publication-priority` to check that ongoing source edits and pending retries both receive dispatches under a constrained source budget.

Use `npm run test:portable-selected-feed` to verify scoped pagination and discovery of a selected edit after unrelated changes. The trial also checks compatibility with unfiltered sources.

Use `npm run test:portable-quiet-feed` to verify that quiet polling leaves request capacity for the next edit and that a moved source head resumes per-group reads.

Use `npm run test:portable-multi-group-feed` to verify discovery, signing, and delivery during unrelated source activity and check recovery with older publishers.

Use `npm run test:portable-latest-feed` to verify that repeated edits to one selected note leave room to discover and publish a correction to another note in the same cycle.

For a production pilot, preserve the independent store's original signed import and receipts from two later corrections. Each receipt should show the superseded revision withheld and a fresh recall returning the new commitment with its applicable version guidance. The [conformance guide](./portable-handoff-conformance.md) describes the test vectors and pilot evidence.

Use the [operator receipt kit source](../scripts/portable-operator-receipt-kit/) or download `portable-operator-receipt-kit` from a successful Core CI run. Its capture command collects the current issuer bundle and fresh witness proofs against a receiver's observed recall. Capture each stage before the next source edit. The separate verifier checks the assembled receipt chain offline. [GitHub artifact downloads](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/download-workflow-artifacts)
