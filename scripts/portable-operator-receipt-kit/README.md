# Verify a portable correction pilot offline

This kit verifies an original import and two later corrections against an issuer, a receiver operator, and a fixed witness roster. It needs Python 3.11 or later and OpenSSL 3. It makes no network requests and reads no receiver database.

From the extracted directory, verify the fictional Cedar example and run the rejection tests.

    python receipt.py verify synthetic-pins.json synthetic-packet.json
    python smoke.py

To select OpenSSL explicitly, add --openssl /path/to/openssl after receipt.py or pass its path as the first argument to smoke.py.

## Capture observations in your existing store

Use one test note with a single stable source. Import the original once. Edit the source twice and let your regular correction pipeline run. Save the original and both later issuer-signed bundles as each arrives. Before each correction is applied, record whether your store withheld the predecessor. After each change, perform a new recall and record the revision and SHA-256 of the exact UTF-8 Markdown returned.

Prepare pins.json independently from the packet. Use the synthetic pins file as the schema. Accept the issuer key, receiver operator key and ordered witness keys through their existing trust channels. Set the minimum witness approvals to the agreed policy. Record the authorized copy ID, the original commitment you accepted during import, a stable opaque store identifier and the SHA-256 of its receiver build. Have the verifier issue one unique random 16-byte lowercase hexadecimal challenge before each observation. Public keys are unpadded Base64URL-encoded Ed25519 SPKI DER. Your receipt private key stays with you.

Prepare one captured-stage.json per stage with these fields.

| Field | Value |
|---|---|
| issuer_bundle | The unchanged signed envelope from the issuer. |
| witnesses | One entry per pinned witness in roster order. Each entry is null or contains the challenge as nonce and the signed reply as envelope. |
| observation | The normalized report from your receiver, described below. |

The observation has version 1, nonce, recorded_at (an ISO 8601 timestamp with UTC offset), store_instance, receiver_sha256, issuer_key (the issuer's Base64URL SHA-256 SPKI fingerprint), record_id, source_record_id and source_revision. Set previous_revision and previous_commitment to the accepted predecessor. Both fields are null for the original. Set withheld to true for a confirmed withholding and null for the original. Include recall with record_id, revision, commitment and markdown_sha256. Include any version or context judgments your operator recorded in applicability, or use null.

Sign that observation locally.

    python receipt.py sign pins.json captured-stage.json operator-private.pem

Save the stdout envelope as operator_receipt. Assemble packet.json with a descriptive fixture string and a receipts array containing the three stages in order. Each entry holds issuer_bundle, witnesses, and operator_receipt. Then run python receipt.py verify pins.json packet.json.

## Reading the result

A passing result checks the three signed revisions against the original commitment, confirms continuity from the same source, verifies the operator's reported withholding and recall, and checks the pinned witness quorum for the replacement commitments. Operator signatures attribute observations and applicability judgments. Independent operation, source-edit automation, and correctness of the judgments are established through the pilot itself.

The packet includes full signed Markdown, source identifiers and other provenance. Base64URL is reversible. Use a shareable test note or transfer the packet privately. Keep credentials and private keys outside the packet. Removing part of a signed body invalidates that proof.

The supplied sample was generated with disposable keys and fictional content. Its pins are for the sample. A live pilot uses independently supplied pins.
