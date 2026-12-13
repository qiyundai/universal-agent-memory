# Keep a local MCP memory graph current

This optional connector updates a local JSONL graph used by `@modelcontextprotocol/server-memory`. Once you import a signed Markdown note, the connector periodically verifies the copy and writes the approved title, revision and Markdown into the graph. A client can find the updated note through the stock `search_nodes` tool without a UAM connection.

## Install

Use a checkout or extract the `portable-mcp-memory` artifact from a successful Core CI run. Run these commands at its root with Node.js 26.14.0. The receiver uses Node built-ins. The connector installs the pinned memory server in its own directory.

```sh
npm ci --prefix integrations/mcp-memory --ignore-scripts
node --test integrations/mcp-memory/project.test.mjs
```

Start with a disposable graph and a restricted data directory owned by the account running the connector. Use the same access boundary for the source and destination. All readers of the graph can read the copied text. Keep grants, signing material and receiver databases out of the graph.

## Import once

Obtain an issuer-signed bundle, the published copy ID, trusted public keys and read grants from the operator. Use absolute paths. Replace the placeholders in this example and save it as a private `import.json` outside your checkout. Public keys use unpadded base64url Ed25519 SPKI DER.

```json
{
  "api_version": 1,
  "operation": "import",
  "file": "/var/lib/uam/receiver.sqlite",
  "issuer": {
    "name": "team",
    "endpoint": "https://issuer.example",
    "public_key": "<issuer key>",
    "bearer": "<issuer read grant>",
    "pull": true
  },
  "publishers": [
    {"endpoint": "https://publisher.example/mcp", "space_id": "<space ID>", "bearer": "<source read grant>"}
  ],
  "revision_witness": {
    "endpoint": "https://witness.example/check",
    "public_key": "<witness key>",
    "bearer": "<witness read grant>"
  },
  "record_ids": ["<published copy ID>"],
  "bundle": {"payload": "<signed payload>", "signature": "<signature>"}
}
```

```sh
node scripts/portable-signed-interop-receiver.mjs --store-root /var/lib/uam < import.json
```

Check that the response returns the intended record. The response includes the Markdown. Use the same witness configuration on import and refresh. The example trusts one witness. The receiver also accepts a signed witness quorum through `revision_witnesses`.

## Refresh in the background

Create a private `recall.json` from the import request. Set `operation` to `recall` and remove the `bundle` field. Keep `issuer.pull` enabled. Include the full selection of up to 100 distinct, previously imported IDs. Set the memory server's `MEMORY_FILE_PATH` to the same absolute JSONL path used here.

```sh
node integrations/mcp-memory/project.mjs --store-root /var/lib/uam --graph /var/lib/uam/memory.jsonl --interval-ms 60000 < recall.json
```

The process refreshes immediately and waits the specified interval after each round. It reads its request once. Restart it to rotate grants or change selections. The interval range is 1 second to 24 hours. Omit `--interval-ms` for one pass. A one-pass exit code of 2 means a refresh failed or some records were withheld. Startup errors exit with code 1. Inspect each JSON result for `complete`, `available`, `withheld`, `changed` or `error`. Keep this process supervised if continual updates matter.

## Reconnect existing plain Markdown

For a graph that already contains plain copies, choose one entity type dedicated to mutable imports. Start this mode with a fresh graph sidecar. Use the same signed recall request as above.

```sh
node integrations/mcp-memory/project.mjs --store-root /var/lib/uam --graph /var/lib/uam/imports.jsonl --follow-plain-type "Synced reference" --interval-ms 60000 < recall.json
```

This mode updates existing observations in place. It creates no new entities. The option authorizes updates of **every exact match** in that type. Keep archives and local quotations in other types. Two identical observations in the same type are indistinguishable. The connector cannot infer the intent of a copy from its text.

By default the connector compares entire Markdown strings, including whitespace. It learns fingerprints from previously stored copies after checking their issuer signatures, and from newly verified recalls. It can recognize the last stored revision even when the source changed before the first refresh. A late copy of an earlier observed revision can also be corrected. Versions that were never observed, partial excerpts, reformatted copies and local edits have no exact match. The connector leaves them alone. A match against multiple known copy IDs stays ambiguous even if only one of those IDs is now selected.

A unique match identifies a candidate. Only fresh verified content can replace it. When unavailable, a matching observation becomes an opaque `UAM/withheld/1 ` marker tied to the graph key, type and entity name. When verification recovers the connector can restore it in place. Deleting or changing the marker prevents that restoration. Duplicate observations that would become identical within one entity collapse to one. The graph may still return historical and locally edited notes on broad searches.

The sidecar pins the mode and type and retains a random key and keyed fingerprints for observed bodies and copy IDs. Protect and back it up with the graph. It grows with distinct observed text. Losing it loses earlier matches and the ability to restore held observations. Keep each graph within one access boundary.

Results also report `matched`, `ambiguous` and `held` observation counts. An ambiguous match makes the round incomplete. Check `matched` even if all selected records are available. An available record can have no matching plain observation.

### Copies moved between text editors

Add `--portable-text` to the `--follow-plain-type` command when the import process can change the following details.

- One leading UTF-8 byte-order mark
- Uniform LF or CRLF line endings
- One optional final newline

Enable this option at initial setup. The sidecar pins the choice. Use a dedicated type where these differences are safe to ignore. The receiver still verifies the original signed payload. Matching uses the whole body after accounting for these three differences. If two observed IDs match under these rules, even a byte-identical copy remains ambiguous.

Corrections retain the destination's recognizable format. A line with no newline gives no evidence about line endings, so new lines use LF. Mixed line endings, bare carriage returns, multiple leading marks and multiple final newlines fall back to exact matching and the source format. Spaces, Unicode composition, headings and command text remain significant. The `UAM/withheld/2 ` marker authenticates the format so a recovery can restore it after a restart.

## When an archive appears first

The stock search returns matching entities in file order. If an archive comes first, a client reading just one hit can still use old guidance. For clients that should see only the selected records, run the default connector against a separate, initially empty JSONL file using the same signed recall request. Point that client's `MEMORY_FILE_PATH` at the separate file. Keep other writers out of it. This trades access to local notes and relationships for a narrower search. It still has the usual polling delay.

Run `node integrations/mcp-memory/scale.mjs` to reproduce the difference on a temporary local graph. The fixture projects two successive changes for 100 synthetic records onto 5,000 Windows-formatted copies among 50,000 entities. It checks all other entities and a quiet refresh. The query for one record deliberately puts 50 archives before the first corrected copy. The script checks rank 51 there and rank 1 in both the dedicated graph and the mixed graph through the search view below. This measures local writes and search behavior. It skips signature checks, network calls and model sessions.

## Search a mixed graph without changing it

To keep local notes searchable alongside verified guidance, point a client at this optional stdio MCP server. It exposes one tool, `search_nodes`. Use absolute paths in the client's process configuration.

```sh
node /opt/uam/integrations/mcp-memory/search.mjs --store-root /var/lib/uam --graph /var/lib/uam/imports.jsonl --request /var/lib/uam/recall.json --follow-plain-type "Synced reference" --portable-text --max-results 5 --max-observations 3
```

Use the private recall file described above with a nonempty selection. The path goes on the command line. Keep the grants inside the file and restrict its permissions. Give this process the same access as the background connector. Match its type and text mode if sharing a graph. This server can run alone after the signed import. Each search checks the source, updates receiver and sidecar state, and reads the graph. It never writes the graph. If it cannot verify the entire selection, read the graph or locate an eligible observation for every selected record, the call returns an error. Even local searches depend on verification being available.

The client supplies `query` and optionally `limit` and `observationLimit`. The two optional command-line maxima are positive integers and cap the corresponding values even if the client omits them. An observation limit of zero requests counts without text. Entity and observation limits do not cap the number of related edges or response bytes.

- Matching uses case-insensitive substrings. Current verified matches rank first. A query for an old command can find the current instructions while a recognized older body is still present anywhere in the graph. The replacement must have an eligible observation in the selected type. Fingerprints alone cannot reconstruct a removed phrase.
- The view hides recognized copies outside that type, ambiguous bodies and withheld markers. It prefers different verified sources before repeating the same source. It applies both limits after ranking. One slot can still omit a second relevant source.
- Other local text, including edited copies and unknown older versions, remains unverified and searchable. Names and relations can also contain stale information. Use the original graph separately for archive access. Clients using stock search directly still see the original file order.
- Every call scans the graph. Calls in one process run serially. Measure verification latency, graph size and concurrent load before choosing this mode for frequent searches.

### Restrict search to verified guidance

Add `--verified-only` to the search server command to exclude all unverified observations, local names, types and relations. This is a server setting. Clients cannot turn it off through tool arguments. Results use opaque names scoped to this graph and return the current signed Markdown once per matching source. Known old wording can still redirect to that body. An unknown or expired phrase alone yields no result. A missing eligible copy still blocks the selection. Use this mode when leaving unrelated local notes out of the results is acceptable.

### Recover missing copy history

An installation that first saw revision 3 cannot identify an untagged copy of revision 1 from the current signature alone. The server checks for at least one recognized observation per selected ID before returning any results. An incomplete selection can block even unrelated searches. Check the graph path, designated type, text mode and selected IDs before attempting recovery.

If the issuer retained and shared history, add `--issuer-history` to the search command or to `project.mjs` with `--follow-plain-type`. This requires a current import and a separate issuer grant. The connector sends batches of up to 16 selected IDs, revisions and commitments. It allows up to eight concurrent history requests per recall. After downloading new history it rechecks the issuer and source before adding any searchable matches. Allow for those extra checks when sizing a shared quota. Matching takes place locally. A missing or invalid history response blocks that refresh. The sidecar caches verified mappings, so unchanged records do not need another history fetch. Normal live checks still apply.

The operator sets `retainMarkdownHistory` to true in the signing configuration and grants the same published ID in both `historyRecordIds` and `bundleRecordIds` for the reader. This lets that reader test guesses about prior text against SHA-256 hashes. Enable it only within the intended access boundary. New installations can recognize up to 256 previous signed publications recorded while retention was enabled. Previously learned matches can outlive that window and the grant.

For longer retention, set `retainMarkdownHistory` to `"paged"` and add the ID to `pagedHistoryRecordIds` alongside both existing grants. Upgrade the issuer service and receiver first. This keeps up to 16 pages of 64 prior publications plus an inline tail of up to 63. The oldest full page expires on rollover. The receiver verifies each page against the signed manifest and asks only for missing pages, in groups of up to 100. If a download fails, the same process can reuse verified pages on retry after checking the latest signed manifest. Unfinished downloads never add searchable matches and are lost on exit. The issuer can observe which page hashes it requests. New installations still cannot recognize copies that predate enrollment or have expired.

If you kept the original signed import, add `--prior-import /var/lib/uam/import-v1.json` to the search command for one successful lookup. Use a private, absolute path to the original import request or its signed bundle. Repeat the option for up to 100 files. The server verifies the signature with the configured issuer name and key. Every supplied revision must be older than the corresponding currently approved record in the selection. A recovery file never supplies the answer or replaces the current stored revision. The sidecar learns keyed fingerprints and subsequent sessions can omit the files. Keep the originals private. They may contain old text and grants.

The coverage check counts recognized sources. An unrecognized older version can still appear as local text when another copy of that source is recognized. Without issuer history, a prior signed import or a matching sidecar entry, this server cannot prove which note an untagged old body came from.

## Ownership and limits

- Use one active selection per graph. The adjacent `.uam.sqlite` file binds the graph to the receiver database path and issuer and serializes overlapping refreshes before they check for updates. Stop older workers before changing the selection. Keep both files on a local filesystem with reliable locking.
- In the default mode the connector reserves issuer-specific `uam:` names, type `uam.signed-copy.v1` and observations beginning with `UAM/1 ` on those entities. Other observations and relations stay in place. The connector refuses to rewrite an unrecognized graph record or a colliding entity of another type. Removing an ID from the selection withdraws its managed text on the next successful refresh. An empty selection withdraws all its managed observations.
- A verification failure or missing approval withdraws affected text. If a larger replacement would exceed a graph limit, the connector attempts to withdraw superseded text and reports failure. Provide the same `MEMORY_MAX_*` limits to the connector and the memory server. Check available storage and refresh again after a write failure.
- The connector uses the pinned 2.2.3 graph manager's locking, loading and atomic save methods. These are package-specific APIs. Run the tests before changing the package version. Existing readers may retain old results until they search again.
- A stopped process, an unwritable graph or a delay between polls can leave earlier text visible. Unmanaged duplicates, exports, chat histories and other stores are outside this connector's reach. For decisions requiring live verification use the signed receiver at read time.
