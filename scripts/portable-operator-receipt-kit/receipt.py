import argparse
import base64
from datetime import datetime
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory

RECEIPT = "uam-pilot-operator-receipt-v1"
DER_PREFIX = bytes.fromhex("302a300506032b6570032100")
MAX_FILE = 4 * 1024 * 1024
RECEIPT_FIELDS = ("version", "nonce", "recorded_at", "store_instance", "receiver_sha256", "issuer_key",
                  "record_id", "source_record_id", "source_revision", "previous_revision", "previous_commitment",
                  "withheld", "recall", "applicability")


class ReceiptError(ValueError):
    pass


def require(test, reason):
    if not test:
        raise ReceiptError(reason)


def shape(value, names):
    require(type(value) is dict and set(value) == set(names), "unexpected fields")
    return {name: value[name] for name in names}


def unique_fields(pairs):
    value = dict(pairs)
    require(len(value) == len(pairs), "repeated JSON field")
    return value


def read_json(raw):
    return json.loads(raw.decode("utf-8"), object_pairs_hook=unique_fields,
                      parse_constant=lambda _value: require(False, "nonfinite JSON number"))


def file_json(file):
    require(file.stat().st_size <= MAX_FILE, "file too large")
    return read_json(file.read_bytes())


def compact(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")


def encode(value):
    return base64.urlsafe_b64encode(value).decode("ascii").rstrip("=")


def decode(value, maximum):
    require(type(value) is str and len(value) <= maximum and re.fullmatch(r"[A-Za-z0-9_-]+", value), "invalid base64url")
    data = base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))
    require(encode(data) == value, "noncanonical base64url")
    return data


def is_hex(value, count):
    return type(value) is str and len(value) == count and bool(re.fullmatch(r"[0-9a-f]+", value))


def is_revision(value):
    return type(value) is int and 1 <= value <= 9007199254740991


def public_key(value):
    key = decode(value, 60)
    require(len(key) == 44 and key.startswith(DER_PREFIX), "invalid Ed25519 pin")
    return key


def sha(value):
    return hashlib.sha256(value).hexdigest()


def command(openssl, *args):
    process = subprocess.run([openssl, *args], check=False, capture_output=True, timeout=5)
    require(process.returncode == 0, "OpenSSL operation failed")
    return process.stdout


def canonical_envelope(envelope):
    envelope = shape(envelope, ("payload", "signature"))
    raw = decode(envelope["payload"], 1024 * 1024)
    signature = decode(envelope["signature"], 86)
    require(len(signature) == 64, "invalid Ed25519 signature size")
    payload = read_json(raw)
    require(compact(payload) == raw, "noncanonical payload bytes")
    return payload, signature


def verify(envelope, key, domain, openssl):
    body, signature = canonical_envelope(envelope)
    domain = domain(body) if callable(domain) else domain
    with TemporaryDirectory() as temporary:
        work = Path(temporary)
        data, sig, public = (work / name for name in ("message", "signature", "public"))
        data.write_bytes((domain + "." + envelope["payload"]).encode("ascii"))
        sig.write_bytes(signature)
        public.write_bytes(public_key(key))
        command(openssl, "pkeyutl", "-verify", "-pubin", "-keyform", "DER", "-inkey", public,
                "-rawin", "-in", data, "-sigfile", sig)
    return body


def issuer_domain(body):
    require(type(body["version"]) is int and body["version"] in (1, 2), "unsupported issuer bundle version")
    return "uam-derived-v" + str(body["version"])


def issuer_record(bundle):
    names = ("version", "issuer", "record", "receipts", "ancestors")
    require(tuple(bundle) == names, "noncanonical issuer fields")
    record = bundle["record"]
    require(tuple(record) == ("id", "space_id", "path", "title", "markdown", "revision", "status", "derived"),
            "noncanonical derived record fields")
    require(type(record["id"]) is str and bool(record["id"]) and type(record["markdown"]) is str and
            is_revision(record["revision"]) and record["status"] == "active" and record["derived"] is True,
            "invalid derived record")
    require(type(bundle["receipts"]) is list and len(bundle["receipts"]) == 1, "select a pilot note with one source receipt")
    source = bundle["receipts"][0]
    require(tuple(source) == ("endpoint", "space_id", "record_id", "revision", "witness") and
            is_revision(source["revision"]), "invalid source receipt")
    ancestors = bundle["ancestors"]
    keys = ("id", "revision") if bundle["version"] == 1 else ("id", "revision", "commitment")
    require(type(ancestors) is list and all(tuple(item) == keys for item in ancestors), "noncanonical ancestor fields")
    committed = {field: bundle[field] for field in ("version", "record", "receipts", "ancestors")}
    return record, source, sha(compact(committed))


def inspect_original(identity, envelope, openssl):
    identity = shape(identity, ("issuer", "issuer_name", "record_id", "revision"))
    require(all(type(identity[field]) is str and identity[field] for field in ("issuer_name", "record_id")) and
            is_revision(identity["revision"]), "invalid original identity")
    bundle = verify(envelope, identity["issuer"], issuer_domain, openssl)
    record, source, commitment = issuer_record(bundle)
    require(bundle["issuer"] == identity["issuer_name"] and record["id"] == identity["record_id"],
            "unexpected original issuer or copy")
    require(record["revision"] == identity["revision"], "unexpected original revision")
    require(all(type(source[field]) is str and source[field] for field in ("endpoint", "space_id", "record_id")),
            "invalid original source identity")
    return {"record_id": record["id"], "revision": record["revision"],
            "source": {field: source[field] for field in ("space_id", "record_id", "revision")},
            "initial_commitment": commitment, "markdown_sha256": sha(record["markdown"].encode("utf-8"))}


def trusted(pins):
    required = ("issuer", "operator", "witnesses", "min_approval", "challenges",
                "receiver_sha256", "instance", "issuer_name", "record_id", "initial_commitment")
    value = shape(pins, required)
    members = value["witnesses"]
    require(type(members) is list and len(members) in range(1, 17), "invalid witness roster")
    public = [public_key(value[name]) for name in ("issuer", "operator")] + [public_key(key) for key in members]
    require(len(set(public)) == len(public), "issuer, operator and witness pins must be distinct")
    approvals = value["min_approval"]
    require(type(approvals) is int and len(members) // 2 < approvals <= len(members), "invalid quorum")
    challenges = value["challenges"]
    require(type(challenges) is list and len(challenges) == 3 and all(is_hex(item, 32) for item in challenges) and
            len(set(challenges)) == 3, "invalid operator challenges")
    require(is_hex(value["initial_commitment"], 64) and is_hex(value["receiver_sha256"], 64) and
            type(value["issuer_name"]) is str and type(value["record_id"]) is str and type(value["instance"]) is str,
            "invalid pilot pins")
    return value, encode(hashlib.sha256(public[0]).digest())


def approvals(stage, pins, issuer_key, expected, nonces, openssl):
    witnesses = stage["witnesses"]
    require(type(witnesses) is list and len(witnesses) == len(pins["witnesses"]), "invalid proof list")
    count = 0
    for key, entry in zip(pins["witnesses"], witnesses, strict=True):
        if entry is None:
            continue
        entry = shape(entry, ("nonce", "envelope"))
        proof = verify(entry["envelope"], key, "uam-revision-witness-v2", openssl)
        require(tuple(proof) == ("version", "issuer", "issuer_key", "nonce", "records"), "noncanonical witness fields")
        nonce = entry["nonce"]
        require(is_hex(nonce, 32) and nonce not in nonces and proof["nonce"] == nonce, "witness nonce mismatch or replay")
        nonces.add(nonce)
        require(type(proof["version"]) is int and proof["version"] == 2 and proof["issuer"] == pins["issuer_name"] and
                proof["issuer_key"] == issuer_key and proof["records"] == [expected] and
                tuple(proof["records"][0]) == tuple(expected) and is_revision(proof["records"][0]["revision"]) and
                proof["records"][0]["conflict"] is False,
                "witness does not confirm this commitment")
        count += 1
    require(count >= pins["min_approval"], "insufficient distinct witness approvals")
    return count


def validate(pins, packet, openssl):
    pins, issuer_key = trusted(pins)
    rows = shape(packet, ("fixture", "receipts"))["receipts"]
    require(type(rows) is list and len(rows) == 3, "expected an original receipt and two correction receipts")
    baseline = None
    previous, previous_time, previous_source = None, None, None
    nonces = set(pins["challenges"])
    result = []
    for index, stage in enumerate(rows):
        stage = shape(stage, ("issuer_bundle", "witnesses", "operator_receipt"))
        bundle = verify(stage["issuer_bundle"], pins["issuer"], issuer_domain, openssl)
        record, source, commitment = issuer_record(bundle)
        receipt = verify(stage["operator_receipt"], pins["operator"], RECEIPT, openssl)
        receipt_fields = (*RECEIPT_FIELDS, "evidence_sha256")
        require(tuple(receipt) == receipt_fields and type(receipt["version"]) is int and receipt["version"] == 1,
                "invalid operator receipt fields")
        require(receipt["evidence_sha256"] == stage_evidence(stage["issuer_bundle"], stage["witnesses"]),
                "operator receipt does not bind these signed proofs")
        observed_at = datetime.fromisoformat(receipt["recorded_at"])
        require(observed_at.tzinfo is not None and (previous_time is None or previous_time < observed_at),
                "receipt times out of order")
        current_revision = record["revision"]
        record_id = record["id"]
        source_identity = tuple(source[field] for field in ("endpoint", "space_id", "record_id"))
        require(bundle["issuer"] == pins["issuer_name"] and record_id == pins["record_id"] and
                receipt["nonce"] == pins["challenges"][index] and receipt["issuer_key"] == issuer_key and
                receipt["store_instance"] == pins["instance"] and receipt["receiver_sha256"] == pins["receiver_sha256"] and
                receipt["source_record_id"] == source["record_id"] and receipt["source_revision"] == source["revision"] and
                receipt["record_id"] == record_id, "operator, source or store binding mismatch")
        require(receipt["recall"] == {"record_id": record_id, "revision": current_revision, "commitment": commitment,
                                     "markdown_sha256": sha(record["markdown"].encode("utf-8"))},
                "operator recall does not match the issuer-signed record")
        if previous is None:
            require(commitment == pins["initial_commitment"] and receipt["previous_revision"] is None and
                    receipt["previous_commitment"] is None and receipt["withheld"] is None, "original branch mismatch")
            baseline = source_identity
        else:
            require(receipt["previous_revision"] == previous[0] and receipt["previous_commitment"] == previous[1] and
                    current_revision > previous[0] and source_identity == baseline and source["revision"] > previous_source,
                    "correction branch or revision mismatch")
            require(receipt["withheld"] is True, "missing withheld predecessor observation")
        count = approvals(stage, pins, issuer_key, {"record_id": record_id, "revision": current_revision,
                          "commitment": commitment, "conflict": False}, nonces, openssl)
        require(len(compact(receipt["applicability"])) <= 4096, "applicability observation too large")
        result.append({"revision": current_revision, "source_revision": source["revision"], "commitment": commitment,
                       "withheld": previous[0] if previous else None, "approvals": count})
        previous, previous_time, previous_source = (current_revision, commitment), observed_at, source["revision"]
    return {"accepted": True, "stages": result}


def stage_evidence(bundle, witnesses):
    ordered_bundle = shape(bundle, ("payload", "signature"))
    proofs = []
    for witness in witnesses:
        if witness is None:
            proofs.append(None)
            continue
        proof = shape(witness, ("nonce", "envelope"))
        proof["envelope"] = shape(proof["envelope"], ("payload", "signature"))
        proofs.append(proof)
    return sha(compact({"issuer_bundle": ordered_bundle, "witnesses": proofs}))


def sign_receipt(pins, captured, key, openssl):
    pins, _ = trusted(pins)
    public_der = command(openssl, "pkey", "-in", key, "-pubout", "-outform", "DER")
    require(public_der == public_key(pins["operator"]), "operator key does not match independently supplied pin")
    captured = shape(captured, ("issuer_bundle", "witnesses", "observation"))
    observation = shape(captured["observation"], RECEIPT_FIELDS)
    observation["evidence_sha256"] = stage_evidence(captured["issuer_bundle"], captured["witnesses"])
    require(observation["nonce"] in pins["challenges"] and observation["store_instance"] == pins["instance"] and
            observation["receiver_sha256"] == pins["receiver_sha256"] and observation["record_id"] == pins["record_id"],
            "observation does not match this pilot")
    wire = encode(compact(observation))
    with TemporaryDirectory() as temporary:
        file = Path(temporary) / "message"
        file.write_bytes((RECEIPT + "." + wire).encode("ascii"))
        signature = command(openssl, "pkeyutl", "-sign", "-inkey", key, "-rawin", "-in", file)
    require(len(signature) == 64, "invalid operator signature")
    return {"payload": wire, "signature": encode(signature)}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--openssl", default="openssl")
    subparsers = parser.add_subparsers(dest="operation", required=True)
    inspect_cli = subparsers.add_parser("inspect")
    verify_cli = subparsers.add_parser("verify")
    sign_cli = subparsers.add_parser("sign")
    inspect_cli.add_argument("identity", type=Path)
    inspect_cli.add_argument("bundle", type=Path)
    verify_cli.add_argument("pins", type=Path)
    verify_cli.add_argument("packet", type=Path)
    sign_cli.add_argument("pins", type=Path)
    sign_cli.add_argument("captured_stage", type=Path)
    sign_cli.add_argument("operator_key", type=Path)
    args = parser.parse_args()
    try:
        if args.operation == "inspect":
            result = inspect_original(file_json(args.identity), file_json(args.bundle), args.openssl)
        elif args.operation == "verify":
            result = validate(file_json(args.pins), file_json(args.packet), args.openssl)
        else:
            result = sign_receipt(file_json(args.pins), file_json(args.captured_stage), args.operator_key, args.openssl)
        print(json.dumps(result, separators=(",", ":")))
    except (OSError, ValueError, TypeError, KeyError, OverflowError, RecursionError, subprocess.SubprocessError) as error:
        print('{"accepted":false}')
        print(error if isinstance(error, ReceiptError) else type(error).__name__, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
