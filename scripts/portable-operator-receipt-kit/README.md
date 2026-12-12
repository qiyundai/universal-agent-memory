# Verify a portable correction pilot offline

This kit verifies an original import and two later corrections against an issuer, a receiver operator, and a fixed witness roster. It needs Python 3.11 or later and OpenSSL 3. `receipt.py` works offline. `capture.py` collects live proofs over HTTPS using read grants. Both work from files supplied by the operator and need no access to the receiver database.

From the extracted directory, verify the fictional Cedar example and run the rejection tests.

    python receipt.py verify synthetic-pins.json synthetic-packet.json
    python smoke.py

To select OpenSSL explicitly, add --openssl /path/to/openssl after receipt.py or pass its path as the first argument to smoke.py.

## Capture observations in your existing store

Use one test note with a single stable source. Import the original once. Edit the source twice and let your regular correction pipeline run. Save the original and both later issuer-signed bundles as each arrives. Before each correction is applied, record whether your store withheld the predecessor. After each change, perform a new recall and record the revision and SHA-256 of the exact UTF-8 Markdown returned.

Prepare pins.json independently from the packet. Use the synthetic pins file as the schema. Accept the issuer key, receiver operator key and ordered witness keys through their existing trust channels. Set the minimum witness approvals to the agreed policy. Record the authorized copy ID, the original commitment you accepted during import, a stable opaque store identifier and the SHA-256 of its receiver build. Have the verifier issue one unique random 16-byte lowercase hexadecimal challenge before each observation. Public keys are unpadded Base64URL-encoded Ed25519 SPKI DER. Your receipt private key stays with you.

### Check the original bundle

Before the first import, get the issuer's public key, issuer name, authorized copy ID and expected first revision through your existing trust channel. Put them in `identity.json` as `issuer`, `issuer_name`, `record_id` and `revision`. Ask the issuer for the exact signed envelope containing `payload` and `signature` and save it as `original.json`.

    python receipt.py inspect identity.json original.json

Compare the reported source IDs and revision to the handoff. Use the exact envelope for the store's first live import. After the store admits it and checks the current source and witnesses, use the reported `initial_commitment` in `pins.json`. The command reads local files and prints a candidate commitment. The issuer's bundle endpoint serves the current revision, so collect the original before an edit supersedes it. The live import and capture still verify freshness with the configured authorities.

### Capture a live stage

Configure `services.json` with the scoped issuer bundle endpoint and the fixed witness check endpoints in the order of their public keys in `pins.json`. Set the named environment variables to your read grants.

```json
{
  "issuer": {"endpoint": "https://issuer.example/bundle", "bearer_env": "UAM_ISSUER_READ"},
  "witnesses": [{"endpoint": "https://witness.example/check", "bearer_env": "UAM_WITNESS_READ"}]
}
```

For each successful recall, write `observation.json` with `nonce` from the verifier, `recorded_at` as an ISO 8601 timestamp with offset, `previous_revision`, `previous_commitment`, `stale_recall`, `recall` and `applicability`. Use null for the previous revision, previous commitment and stale recall at the original import. For corrections, use the predecessor from the last captured stage and the store's result from before it admitted the replacement. Set `applicability` to the operator's recorded version judgments or null.

Both recall fields use the standalone receiver's format with `records`, `unavailable` and `complete`. For the fresh recall, include exactly one record with `id`, `revision` and the exact `markdown`; other receiver record fields may be retained. For a withheld recall, save the store result with an empty `records` array and the target copy ID in `unavailable`. An existing adapter can normalize its own store results to this format.

    python capture.py pins.json services.json observation.json operator-private.pem

Use `--ca-file /path/to/ca.pem` if the endpoints use a private CA, and `--openssl /path/to/openssl` if needed. Save the command's stdout as one stage in the packet's `receipts` array. Run capture after each successful recall, before another source edit supersedes that revision. The issuer and witnesses serve current proofs. Save the three stages in order in `packet.json` with a `fixture` description, then run `python receipt.py verify pins.json packet.json`.

### Supply captured proofs manually

Prepare one captured-stage.json per stage with these fields.

| Field | Value |
|---|---|
| issuer_bundle | The unchanged signed envelope from the issuer. |
| witnesses | One entry per pinned witness in roster order. Each entry is null or contains a fresh witness nonce and the signed reply as envelope. Every witness nonce must differ from the three operator challenges and all other witness nonces. |
| observation | The normalized report from your receiver, described below. |

The observation has version 1, nonce, recorded_at (an ISO 8601 timestamp with UTC offset), store_instance, receiver_sha256, issuer_key (the issuer's Base64URL SHA-256 SPKI fingerprint), record_id, source_record_id and source_revision. Set previous_revision and previous_commitment to the accepted predecessor. Both fields are null for the original. Set withheld to true for a confirmed withholding and null for the original. Include recall with record_id, revision, commitment and markdown_sha256. Include any version or context judgments your operator recorded in applicability, or use null.

Sign that observation locally.

    python receipt.py sign pins.json captured-stage.json operator-private.pem

Save the stdout envelope as operator_receipt. Assemble packet.json with a descriptive fixture string and a receipts array containing the three stages in order. Each entry holds issuer_bundle, witnesses, and operator_receipt. Then run python receipt.py verify pins.json packet.json.

## Reading the result

A passing result checks the three signed revisions against the original commitment, confirms continuity from the same source, verifies the operator's reported withholding and recall, and checks the pinned witness quorum for the replacement commitments. Operator signatures attribute observations and applicability judgments. Independent operation, source-edit automation, and correctness of the judgments are established through the pilot itself.

The packet includes full signed Markdown, source identifiers and other provenance. Base64URL is reversible. Use a shareable test note or transfer the packet privately. Keep credentials and private keys outside the packet. Removing part of a signed body invalidates that proof.

The supplied sample was generated with disposable keys and fictional content. Its pins are for the sample. A live pilot uses independently supplied pins.
