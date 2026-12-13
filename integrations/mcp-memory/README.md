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

## Ownership and limits

- Use one active selection per graph. The adjacent `.uam.sqlite` file binds the graph to the receiver database path and issuer and serializes overlapping refreshes before they check for updates. Stop older workers before changing the selection. Keep both files on a local filesystem with reliable locking.
- The connector reserves issuer-specific `uam:` names, type `uam.signed-copy.v1` and observations beginning with `UAM/1 ` on those entities. Other observations and relations stay in place. The connector refuses to rewrite an unrecognized graph record or a colliding entity of another type. Removing an ID from the selection withdraws its managed text on the next successful refresh. An empty selection withdraws all its managed observations.
- A verification failure or missing approval withdraws affected text. If a larger replacement would exceed a graph limit, the connector attempts to withdraw superseded text and reports failure. Provide the same `MEMORY_MAX_*` limits to the connector and the memory server. Check available storage and refresh again after a write failure.
- The connector uses the pinned 2.2.3 graph manager's locking, loading and atomic save methods. These are package-specific APIs. Run the tests before changing the package version. Existing readers may retain old results until they search again.
- A stopped process, an unwritable graph or a delay between polls can leave earlier text visible. Unmanaged duplicates, exports, chat histories and other stores are outside this connector's reach. For decisions requiring live verification use the signed receiver at read time.
