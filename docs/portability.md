# Move knowledge into or out of UAM

Open **Import memories** and select the destination space. For Notion, export as **Markdown & CSV** with subpages and files included. For Obsidian, choose the vault folder or ZIP it and upload the archive. The Markdown option takes the same folder or ZIP structure. Review the proposed paths, attachments, and unresolved links before importing the selected notes. Pending reviews remain available for 24 hours. [Notion export instructions](https://www.notion.com/help/export-your-content)

An upload accepts up to 24 MiB, 32 MiB expanded, 2,000 archive entries, and 12 MiB per file. Split larger archives into coherent folders so relative links stay together. Notion CSV is retained as fenced Markdown. Obsidian YAML frontmatter remains in the note. Import review reports notes over 24,000 characters, unsupported encodings, and links it could not resolve. Plugin settings, Notion formulas, database views, and proprietary revision history are outside these knowledge exports.

Under **Export options**, download a portable archive of one space, optionally with its retained revision history. Most downloads are ZIP. Large downloads use TAR. Extract the files and open the folder as an Obsidian vault. The `.uam` directory carries the record, attachment, relationship, and history metadata. For larger vaults, `manifest.json` lists the files containing this metadata. A fresh import rebuilds the note graph from Markdown links. The metadata also preserves typed relationships and revisions for inspection.

## Verify copies kept by another store

A receiving store can keep copies of Markdown records and verify them with the publisher before including them in recall. Store each copy with its publisher endpoint, space ID, record ID, and revision. The receiver needs a credential with read access to that space.

Call `check_memory_revisions` over MCP with `space_id` and up to 100 `record_ids`. Supply an empty `known_revisions` array to fetch initial copies, or populate it with `{ "record_id": "…", "revision": 1 }` entries for copies you already hold. The result contains one row per distinct requested ID. An available row has `status: "available"` and the current `revision`. Its `record` contains `id`, `space_id`, `path`, `title`, `markdown`, `revision`, and the `active` or `approved` status when the source revision is newer than the one supplied or the request supplies no revision for that ID. Omitting the entire `known_revisions` field requests revision metadata only.

Before using an available copy, match the source space, record ID, and revision. Apply a newer body atomically and keep any newer revision already committed by a concurrent refresh. A row with `status: "unavailable"`, an invalid reply, a lower source revision, or a failed request means the receiver should withhold the copy. Keep credentials separate from persisted note data.

The local [portable correction trial](../scripts/portable-correction-trial.mjs) exercises an import, a source edit, and recall from two fresh MCP clients.

### Test another receiving store

Run `npm run test:portable-interop` after `npm ci`. The trial starts a disposable loopback publisher and a Python 3 standard-library receiver. It replays [Next.js 14 cookie access](https://nextjs.org/docs/14/app/api-reference/functions/cookies), [Next.js 15 temporary compatibility](https://nextjs.org/docs/15/app/guides/upgrading/version-15#cookies), and [the removal of synchronous access in Next.js 16](https://nextjs.org/docs/app/guides/upgrading/version-16#async-request-apis-breaking-change). It imports once and edits the same Markdown note twice. The independent adapter runs in a fresh process for each recall and receives the same store path each time. The trial verifies the real revision requests, the exact Markdown and provenance links, unchanged decoys, an unimported note, quiet recall without retransferred bodies, and recall after revocation of the adapter’s grant. It prints the path to its evidence JSON.

To test your own store, run `npm run test:portable-interop -- --adapter-command node --adapter-arg /path/to/your-adapter.mjs`. Use one `--adapter-arg` per argument. The runner starts the adapter directly and sends one JSON input on stdin. The fixture supplies its own disposable read-only bearer; keep it separate from record data and output.

```json
{
  "api_version": 1,
  "operation": "import",
  "file": "/path/to/isolated/receiver.sqlite",
  "publisher": {
    "endpoint": "http://127.0.0.1:12345/mcp",
    "space_id": "fixture-space-id",
    "bearer": "disposable-read-grant"
  },
  "record_ids": ["fixture-record-id"]
}
```

On `import`, use `check_memory_revisions` with empty `known_revisions` and persist the verified bodies. On `recall`, use the supplied path as the durable store identity. Check only previously imported requested IDs and send their saved revisions. Return one stdout JSON object with `records` containing the seven portable record fields and `unavailable` containing requested IDs you cannot verify. A row `{ "record_id": "…", "reason": "…" }` also works for an unavailable ID. The selected IDs can be checked in one call or split across calls. The runner independently observes the publisher’s requests and responses and exits with a failure for stale, unverified, or unexpected copies.

The default trial runs without model accounts. Pass `--codex-home /path/to/clean-authenticated-codex-profile` to test both Codex and Claude Code, or select one with `--live-agent codex` or `--live-agent claude`. Install and authenticate each selected agent. For Codex, supply the clean profile path. The agents use fresh sessions and separate receiving stores. Each response must give the right advice per version and the verification code unique to the revision it actually read.

### Refresh local search from changes

Call `read_memory_changes` with `space_id` to capture a checkpoint before importing copies. Pass that checkpoint as `after` to read change notices. Pass an explicit `null` to start at the beginning of the retained journal. A page contains `changes`, `cursor`, `through`, and `has_more`. When `has_more` is true, continue with the returned `cursor` as `after` and the same `through`. Treat cursor values as opaque. Each notice gives the `record_id` and `revision` of an event in the authorized space. A record may appear more than once. The feed includes metadata for archives and deletions.

Check the current revisions for changed IDs that the receiver has copied. Set `include_cursor: true` to get a cursor from the same publisher snapshot as the revision results and changed bodies. Pass that cursor as `witness` on subsequent checks and feed pages to confirm that the publisher still recognizes the state used for those copies. Commit each applied page together with its local search updates and checkpoint. Withhold local search results when access, continuity, or coverage through the verified cursor cannot be established. A `cursor_reset_required` error calls for fresh verification of the selected copies against the restored source. Resetting a cursor alone cannot verify existing copies.

The reference receiver's `beginFollowing()` captures the checkpoint. Use `importRecords(recordIds)` with the selected note IDs. Its `searchCopiedNotes(query)` returns `complete` with the results. When enabled on an existing receiver, it revalidates the previously copied IDs before serving search results. The incremental path fetches bodies only for changed copies. The publisher provides space-wide change metadata to readers of that space, and the receiver keeps its explicitly imported set.

For multi-page catch-up, `read_memory_changes` can also accept `pipeline` with `record_ids`, `known_revisions`, and an optional `limit` up to 160. Supply the copied IDs from the preceding page and use the same request to read the next page of notices. The optional `checked_revisions` object contains `records`, a snapshot `cursor`, and `deferred_record_ids`. Fetch any deferred IDs with `check_memory_revisions` before committing the preceding page. The publisher defers changed bodies after the inline byte budget, while keeping smaller status responses in the page. Receivers can use the separate checks when the publisher returns only change notices.

The reference receiver saves verified results for one unfinished page separately from its search index and checkpoint. After reopening, it authenticates again, requests the same frozen page with the saved witness, and sends the revisions already staged. The publisher can confirm those revisions without resending their bodies. The receiver indexes the page once all selected copies have been verified and catches up to the observed source head before serving search results. Its local `snapshot()` reports committed storage for diagnostics. Use `searchCopiedNotes(query)` or `recall(recordIds)` for verified recall.

### Keep summaries tied to their sources

Run code that turns copied notes into new Markdown through `receiver.derive({ path, title }, render)`. The renderer receives `readCopiedNotes(recordIds)` and `readDerivedNote(id)` and returns the finished Markdown. It can use these readers inside a managed tool session. The receiver captures the exact source versions and local ancestor versions as the renderer reads them. It rechecks them before saving the text and its dependencies together. For regeneration, include the prior derived record's `id`.

Search and recall return verified derived records with `derived: true`. When a source changes, or when an upstream derived record is regenerated, an affected checklist is withheld until it is regenerated from the current inputs. The receiver supports up to 100 source notes and 100 local ancestors per derived record. Capture covers reads through the managed renderer. Text obtained outside those readers has no captured dependencies.

To derive a note from several publishers, configure each authorized publisher as a separate `PortableReceiver`. Pass them to the receiver that stores the derived note, using `publishers: { policy: policyReceiver }` for a named connection. `readCopiedNotes(recordIds)` uses the primary publisher. `readCopiedNotes(recordIds, 'policy')` uses the named connection. The receiver stores the exact publisher endpoint and space with each source. A shared record ID across publishers keeps its own revision per publisher.

Keep the named publisher connections configured when reopening the derived store. A publisher outage or revoked grant withholds each dependent checklist. Search can return verified results from the other publishers with `complete: false`. Each publisher has its own verified snapshot. Configuring a connection gives the managed renderer access to its imported copies. The host controls who can use the derived store and which publisher grants are available to them.

To verify multiple saved receipts together, send `witnesses` with up to 100 cursor tokens and `include_cursor: true` on `check_memory_revisions`. The optional `verified_witnesses` array lists only supplied tokens that still belong to the requested space. The publisher verifies them in the same snapshot as the returned note revisions and cursor. The receiver falls back to separate checks when an older publisher does not support the array. If a verification needs multiple requests, their returned cursors must agree before the receiver uses the results together.

### Transfer a derived note with its receipts

An issuer can call `exportDerived(id, { issuer, privateKey })` to sign an available, locally derived note. A destination configures trusted issuers by name through `issuers: { name: { publicKey, check } }` when creating its receiver. The host-provided `check(ids, { signal })` authenticates a metadata read to the issuer and returns the same array as `checkDerivedExports(ids)`. Each row has `record_id` and `status`. An available row also has `revision`, `digest` (the lowercase SHA-256 of the exact UTF-8 Markdown), and `commitment` (defined below). The caller supplies the issuer trust configuration separately from the bundle.

Pass the signed bundle to `importDerived(bundle)`. The destination verifies the signature with its pinned Ed25519 key, checks the current origin and signed ancestor revisions, then verifies all source receipts using its own publisher connections. It needs publisher read grants without bringing over the issuer's credentials or the original Markdown source bodies. A newer signed revision of the same issuer artifact updates its destination ID. Subsequent recall checks both the issuer status and the publisher receipts again. Imported notes can be read through a managed renderer, which preserves their dependencies when it creates a descendant. To forward a copy, forward its signed bundle unchanged and configure trust separately at the next destination.

When an issuer reports a newer available version of a signed ancestor, search can skip other imports pinned to that ancestor revision under the same issuer. A bare `unavailable` response withholds the affected copy. Bulk revisions to unrelated origin records can still leave search incomplete until the receiver can check enough candidates.

### Follow issuer revisions

For many unrelated origin changes, an issuer can expose `readDerivedExportChanges({ after, through, limit })` through its authenticated metadata transport. Configure the destination's issuer with `changes(request, { signal })` alongside `check`. The journal records writes by the current native derivation writer in the same transaction as the new revision. It seeds existing native derived revisions when first opened. Forwarded imports keep their original issuer and are independently checked.

Omit `after` for an empty current checkpoint or pass `after: null` to start the journal. A page contains `changes`, `cursor`, `through`, and `has_more`. Changes are ordered `{ record_id, revision }` notices, capped at 250 per page. Reuse the opaque `cursor` as `after` and the same `through` until the frozen page range finishes. An unrecognized, restored, or forked cursor returns `{ error: 'cursor_reset_required' }`.

Search persists the highest observed revision for each origin ID with its checkpoint and processes a bounded number of pages per call. It reports incomplete coverage during catch-up or a feed failure. On reset, it replays from the retained start. A previously authenticated higher revision still supersedes the same origin or ancestor under the same pinned issuer key, including when a copy is imported after the event was read. Use increasing revisions for a deliberate revert. The issuer status and source grants are still checked for every import search or recall returns.

### Limit the journal to signed dependencies

An issuer can expose `watchDerivedExportChanges({ subscription, record_ids, membership }, { principal })` to follow selected origins and ancestors. Configure the destination with `watch(request, { signal })` alongside `changes` and `check`. The destination generates the subscription UUID. The host supplies the authenticated principal separately on every scoped watch and read, and authorizes the requested origin scope. Authorize context-free journal reads separately.

Each watch can register up to 250 distinct IDs. The issuer registers those IDs and reads their revision baselines in the same transaction. It returns `{ subscription, membership, revisions }`. Each revision row has `record_id` and a positive `revision`, or `null` for an unknown ID. The first watch can omit `membership`. Follow-up watches and reads send a known receipt with the subscription. Retrying a watch with a retained receipt returns fresh baselines and keeps the original join position. A read returns only revisions after each selected ID joined and among IDs enrolled by that receipt. An empty scoped page can advance the cursor across unrelated changes.

Before accepting a new copy, the destination enrolls its exact signed dependencies and verifies them again with live issuer and source checks. A receiver changing from full replay to scoped replay enrolls its existing signed copies in bounded groups. If the issuer lost a membership receipt or its journal cursor, search reports incomplete coverage, preserves previously observed revisions, and re-enrolls the receiver’s copies. Cursors and receipts are opaque values bound to their subscription.

If a signed ancestor is itself a local import, an authorized watch enrolls its local ID and revision. Those notices stay within authenticated subscriptions that enrolled the ancestor. The forwarded bundle retains its original issuer and signature.

The envelope has `payload` and `signature` fields. Both are unpadded base64url strings. The payload is compact UTF-8 JSON. The signature uses [Ed25519](https://www.rfc-editor.org/rfc/rfc8032#section-5.1.7) over the ASCII bytes of `uam-derived-v1.` or `uam-derived-v2.`, according to the payload version, followed by the encoded payload. Use these JSON field orders and preserve the order of array elements.

| Object | Fields in order |
|---|---|
| Payload | `version` (1 or 2), `issuer`, `record`, `receipts`, `ancestors` |
| Record | `id`, `space_id`, `path`, `title`, `markdown`, `revision`, `status` (`active`), `derived` (`true`) |
| Receipt | `endpoint`, `space_id`, `record_id`, `revision`, `witness` |
| Ancestor (v1) | `id`, `revision` |
| Ancestor (v2) | `id`, `revision`, `commitment` |

The `commitment` is the lowercase SHA-256 of compact UTF-8 JSON with fields `version`, `record`, `receipts`, and `ancestors`, using the exact structures and array order from the signed payload. Issuer key and name are pinned separately. A relay that imports a signed bundle commits to the exact forwarded payload under its own local ancestor ID and revision. A renderer records each ancestor commitment when it reads and saves that ancestor. Later checks compare it with the issuer's live commitment at the same revision. A legacy derived note with uncaptured ancestors needs to be rendered again to produce a witnessed v2 handoff. An existing v1 leaf has a computable commitment and can be witnessed without re-rendering.

Connect to the issuer and publishers configured by the host. A URL or issuer label inside a bundle never creates a connection or assigns a grant. The origin status check and each publisher check establish their own point-in-time verification.

### Test a signed receiver across two issuers

Run `npm run test:portable-signed-interop` after `npm ci`. The fixture uses two publishers with the same record and space IDs at different endpoints. A first issuer signs their combined guidance. A relay imports that bundle and signs a handoff linked to its local imported ancestor. A separate receiver verifies the relay and both publisher receipts with its own read grants over HTTP. The fixture applies two corrections and reopens the receiver on each recall. It checks that the scoped journal reports ancestor advances, the old handoff is withheld before its replacement arrives, and the current versions preserve the correct advice.

Supply `--adapter-command` and repeat `--adapter-arg` to test a receiver of your own. Each subprocess receives one JSON input over stdin and returns one JSON object over stdout. Inputs have `api_version`, `operation`, `file`, `issuer`, `publishers`, and `record_ids`. The `issuer` has `name`, `endpoint`, `bearer`, and `public_key`, an unpadded base64url Ed25519 SPKI public key. The loopback endpoint accepts authenticated JSON POSTs at `/check`, `/watch`, and `/changes`. `/check` takes `{ "record_ids": ["…"] }` and returns the issuer status array. The other two paths use the scoped journal request and response fields above. Each publisher entry has `endpoint`, `space_id`, and `bearer`. Verify its witness using metadata-only `check_memory_revisions`. The fixture uses disposable grants.

On `import`, the input includes one origin ID and its `bundle`. Verify the signature against the configured key, enroll the exact origin and ancestor IDs, check current issuer status and each publisher receipt, then persist the verified copy and subscription state at the provided store path. On `recall`, reopen the same store, read the scoped journal, and verify any copy you return. Output `records` as the original signed record objects, `unavailable` as origin ID strings, and `complete` as whether the requested scope was verified. Return a known superseded ID as unavailable. Report incomplete coverage when a grant or journal needed for the check fails.

The trial also restores an earlier issuer journal and status view while the publisher receipts remain current. A receiver that already observed the newer ancestor must keep the old handoff unavailable during and after re-enrollment. A new receiver with no earlier observation can accept the old handoff if every authority it checks presents the restored state as current. The evidence records both outcomes. Pass `--live-agent claude` to exercise the independent receiver through fresh Claude Code sessions, or `--live-agent codex --codex-home /path/to/clean-authenticated-codex-profile` for Codex.

### Require a revision witness

To protect first-time receivers from issuer rollback, configure the receiver with a separately operated revision witness. After the issuer commits the root and signed ancestor revisions, call `exportDerivedRevisionCheckpoint(ids, { issuer, privateKey })` and deliver that signed checkpoint to the witness. The witness verifies it with the pinned issuer key and stores the highest observed revision and its content commitment for each exact issuer key and record ID. Different issuer-signed commitments for the same revision mark that revision conflicted. A replay or restart preserves the conflict. Only a higher revision can clear it. The witness holds revision metadata and keeps its own signing key separate from the issuer.

Configure `issuers.name.revisionWitness` with the witness's `publicKey` and an authenticated `check(request, { signal })` callback. The request contains `issuer`, `issuer_key`, a fresh `nonce`, and exact `record_ids`. A valid v2 response signs the same issuer, key, and nonce and returns one `{ record_id, revision, commitment, conflict }` row per requested ID. A `null` revision means the witness has no observation. With this option enabled, a copy's root and ancestor revisions and commitments have to match the witness before the receiver checks live issuer status and source grants. A higher witness revision supersedes the copy. A conflicting or different commitment withholds that copy. A missing commitment, a behind witness, or an unreachable witness also withholds the affected copy. Keep the required witness configured when reopening the store.

Both checkpoint and witness envelopes have unpadded base64url `payload` and `signature` fields. Payloads are compact UTF-8 JSON in the field orders below. The `issuer_key` value is the unpadded base64url SHA-256 digest of the issuer's DER SPKI key, and the nonce is 32 lowercase hexadecimal characters. Checkpoint signatures cover `uam-revision-checkpoint-v1.` or `uam-revision-checkpoint-v2.` followed by the encoded payload. Witness signatures cover `uam-revision-witness-v1.` or `uam-revision-witness-v2.` followed by their encoded payload, using the witness's own Ed25519 key. A v1 proof supplies a numeric lower bound and can reject older copies. Witnessed admission requires a matching v2 commitment. Upgrade processes sharing a witness database together so the migration and content merge rules apply to every writer.

| Proof | Fields in order |
|---|---|
| Checkpoint | `version` (1 or 2), `issuer`, `issuer_key`, `records` |
| Witness response | `version` (1 or 2), `issuer`, `issuer_key`, `nonce`, `records` |
| Revision row (v1) | `record_id`, `revision` |
| Checkpoint row (v2) | `record_id`, `revision`, `commitment` |
| Witness row (v2) | `record_id`, `revision`, `commitment`, `conflict` |

Run `npm run test:portable-witness-interop` to compare fresh receivers against the same rolled-back issuer and against different content signed at the same revision. This mode also exercises replay of an old witness response, outage and recovery, and conflict resolution at a higher revision. For a custom adapter, the input adds `revision_witness` with the authenticated `endpoint`, `bearer`, and `public_key` (unpadded base64url Ed25519 SPKI). Post the witness request as JSON to that endpoint. Checkpoint delivery matters if the issuer rolls back before the relevant revision reaches the witness. Separate witnesses can initially accept different commitments if each receives only one branch. In the trial, exchanging the two signed checkpoints lets both witnesses mark the conflict.

### Require agreement among revision witnesses

Configure `issuers.name.revisionWitnesses` with `{ members, maxFaults }` to require agreement among independently operated witnesses. Each of the 1 to 16 members supplies its own pinned Ed25519 `publicKey` and authenticated `check(request, { signal })` callback. Use the same checkpoint and witness response formats as above. Deliver the issuer-signed checkpoints to each witness. The receiver challenges the witnesses in parallel, in batches of up to 100 record IDs per witness.

With `n` members and `f = maxFaults`, the receiver requires `floor((n + f) / 2) + 1` members to match the exact root and all signed ancestor commitments. The same members must cover the full copy, even when its dependencies span batches. Any two qualifying groups share more than `f` members. Under a shared, fixed roster, if at most `f` members can sign conflicting commitments at the same revision, two first-time receivers cannot admit different copies at that revision. Four witnesses with `maxFaults: 1` require three matches. Three agreeing witnesses can admit a copy with the fourth offline. A two-to-two split withholds both versions. A lone signed higher revision cannot raise the receiver's certified revision floor.

The receiver still checks live issuer status and the source grants. Each read verifies that request's proofs. Availability depends on enough witnesses receiving the checkpoint and answering with matching commitments. A shared operator or shared loss of witness history can exceed the configured fault bound. Keep the pinned roster and fault bound when reopening the store. Membership order, endpoints, and credentials can change while the keys stay pinned. The receiver withholds copies if an existing quorum policy is removed or replaced. Moving between policies or rotating member keys requires a continuity mechanism beyond this protocol.

Run `npm run test:portable-witness-agreement` to exercise the multi-witness policy through the native receiver and the independent HTTP adapter. For a custom adapter, the input adds `revision_witnesses: { members, max_faults }` in this mode. Members have the same `endpoint`, `bearer`, and `public_key` fields as `revision_witness`. Configure one witness mode per issuer.

### Hand off an active witness roster

To enable roster changes, provision epoch `0` in the receiver's `revisionWitnesses` configuration and in each witness's `policies[issuer]`, alongside `members` and the fault bound. Witness-side policy members need only their `publicKey`. Provision policy changes through the host that controls the trust settings. Established epochless stores keep their original policy and need a separate migration procedure.

Keep authenticated issuer checkpoints covering the witness's revision history. Build a transfer from those checkpoints, with both signed commitments for a conflict at the same revision or a later authenticated revision. Each old witness verifies that the transfer preserves all the revision state it has retained, durably retires, and signs the transfer. New witnesses verify the retiring quorum, merge the checkpoint state, and sign installation. A valid receiver handoff carries both quorums. Approve a single proposed handoff for each epoch. Retirement remains durable across restarts, so an unavailable successor quorum can interrupt service while installation is incomplete.

Call `oldWitness.retire(issuer, successor, { transition, checkpoints })` and collect a retirement quorum. Call `newWitness.install(issuer, predecessor, { transition, checkpoints, retirement })` to collect an installation quorum. Configure the successor on the receiver and call `adoptWitnessHandoff(issuer, predecessor, { transition, checkpoints, retirement, installation })`. The receiver preserves verified revision floors and checks the active policy again before serving a copy. It tracks individual witness observations within the epoch that signed them. Configure fresh receivers with a current epoch and keys from an authenticated host setting. An older valid handoff alone cannot identify the latest policy. The guarantee assumes the configured fault limit still holds for retired keys and witness state.

The policy digest is the lowercase SHA-256 of the compact JSON array `[sortedKeyFingerprints, maxFaults]`. A v3 witness request adds `epoch` and `policy`, the digest of that roster. Its signed payload has fields in order `version`, `issuer`, `issuer_key`, `epoch`, `policy`, `nonce`, `records`, using v2 rows and the `uam-revision-witness-v3.` signature domain. The snapshot digest is SHA-256 of `uam-witness-snapshot-v1.` followed by compact UTF-8 JSON `{ issuer, issuer_key, records }`, using exact merged witness rows sorted by UTF-8 record ID. Retain the signed checkpoints used to compute it. The handoff payload fields are `version` (1), `issuer`, `issuer_key`, `from_epoch`, `to_epoch` (the next integer), `from_policy`, `to_policy`, `snapshot`. Witnesses sign the encoded payload with `uam-witness-handoff-retired-v1.` or `uam-witness-handoff-installed-v1.`. Each quorum contains `{ fingerprint, envelope }` entries with distinct pinned keys.

Run `npm run test:portable-witness-handoff` to verify a one-key rotation, a receiver-store copy, and the next Markdown revision. Pass `--live-agent claude` to the trial script to read the corrected copy in a fresh Claude Code session. Custom adapters accept `--adapter-command` and `--adapter-arg` as in the signed trial. The adapter configuration includes `revision_witnesses.epoch`. Invoke `adopt_witness_handoff` with `record_ids: []` and `witness_handoff: { predecessor, transition, checkpoints, retirement, installation }`. The predecessor has `epoch`, `max_faults`, and `members` with `public_key`. Return an empty response with `complete: true` after verifying and durably adopting the handoff. The standalone adapter receives one JSON request up to 2 MiB, which limits the size of transfers in this trial.

## Pilot configuration and recovery

Bind a private Cloudflare R2 bucket as `PORTABILITY_BUCKET` on each environment that enables archive import and export. Keep the bucket private. Archive uploads in hosted environments are restricted to vaults or organizations in `UAM_PILOT_VAULTS`. Users download through the authenticated vault route, and a space manager can remove attachments under **Import memories → Manage attachments**. Configure a periodic Worker cleanup invocation for expired previews and unpublished objects. The application also cleans up when imports are staged or discarded.

The D1 recovery snapshot records published attachment object keys, lengths, and SHA-256 hashes. Keep a corresponding authenticated backup of those private R2 objects. Rehearse recovery in a separate private bucket with the same object keys. Compare the size and SHA-256 of each restored object against its published D1 row before attaching the bucket, then verify a download and space permissions on the isolated Worker. Derived indexes can be rebuilt separately from the restored Markdown. [Restore drill](./recovery.md)
