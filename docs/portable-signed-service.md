# Run signed correction services

The signed host runs separately from the UAM Worker. The issuer serves revision metadata from its copy database. A local command reads a source Markdown note, preserves its text and assigns a stable signed copy ID. A separate witness persists issuer-signed checkpoints and answers nonce-bound revision challenges. Both services bind to loopback. Use an HTTPS reverse proxy for remote readers and checkpoint senders.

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

## Verify repeated corrections

`npm run test:portable-signed-service` runs the commands with a disposable publisher. The trial publishes successive revisions of one version-scoped Markdown workaround, restarts the services, and verifies recalls in an independent receiver. The host command provisions fixed rosters through separate witness processes. Epoch handoff tests exercise the witness library's rotation APIs. The bundled trial adapter connects over loopback HTTP. For a remote pilot, configure your receiver's HTTPS transport and its issuer and witness pins independently.

Use `npm run test:portable-signed-service -- --live-agent claude` to verify the final fresh recall with an authenticated Claude Code profile.

For a production pilot, preserve the independent store's original signed import and receipts from two later corrections. Each receipt should show the superseded revision withheld and a fresh recall returning the new commitment with its applicable version guidance. The [conformance guide](./portable-handoff-conformance.md) describes the test vectors and pilot evidence.
