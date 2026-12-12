import base64
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

cwd = Path(__file__).parent
openssl = sys.argv[1] if len(sys.argv) > 1 else "openssl"
tool = [sys.executable, cwd / "receipt.py", "--openssl", openssl]
pins = json.loads((cwd / "synthetic-pins.json").read_text(encoding="utf-8"))
packet = json.loads((cwd / "synthetic-packet.json").read_text(encoding="utf-8"))


def save(path, value):
    path.write_text(json.dumps(value, separators=(",", ":")), encoding="utf-8")
    return path


def invoke(*args, accepted=True, reason=None):
    result = subprocess.run([*tool, *args], capture_output=True, timeout=15)
    assert result.returncode == (0 if accepted else 1), result.stdout
    body = json.loads(result.stdout)
    if not accepted:
        assert body == {"accepted": False}
    if reason is not None:
        assert result.stderr.decode("utf-8").strip() == reason
    return body


def decode(envelope):
    return json.loads(base64.urlsafe_b64decode(envelope["payload"] + "==="))


original = invoke("verify", cwd / "synthetic-pins.json", cwd / "synthetic-packet.json")
assert [row["withheld"] for row in original["stages"]] == [None, 4, 6]
assert [row["revision"] for row in original["stages"]] == [4, 6, 9]
assert [row["source_revision"] for row in original["stages"]] == [10, 12, 15]
assert [row["approvals"] for row in original["stages"]] == [4, 4, 4]
controls = {}
with TemporaryDirectory() as temporary:
    work = Path(temporary)
    initial_bundle = packet["receipts"][0]["issuer_bundle"]
    signed_original = decode(initial_bundle)
    source = signed_original["receipts"][0]
    identity = {key: pins[key] for key in ("issuer", "issuer_name", "record_id")} | {"revision": 4}
    identity_file = save(work / "identity.json", identity)
    original_file = save(work / "original.json", initial_bundle)
    inspected = invoke("inspect", identity_file, original_file)
    assert inspected == {"record_id": pins["record_id"], "revision": 4,
                         "source": {key: source[key] for key in ("space_id", "record_id", "revision")},
                         "initial_commitment": pins["initial_commitment"],
                         "markdown_sha256": hashlib.sha256(signed_original["record"]["markdown"].encode("utf-8")).hexdigest()}

    def refuse_original(name, reason, *, pin=identity, bundle=initial_bundle):
        invoke("inspect", save(work / "candidate-identity.json", pin), save(work / "candidate-bundle.json", bundle),
               accepted=False, reason=reason)
        controls[name] = "rejected"

    refuse_original("later_signed_revision_as_original", "unexpected original revision", bundle=packet["receipts"][1]["issuer_bundle"])
    refuse_original("wrong_original_copy_id", "unexpected original issuer or copy", pin=identity | {"record_id": "other-copy"})
    refuse_original("wrong_original_issuer_name", "unexpected original issuer or copy", pin=identity | {"issuer_name": "other-issuer"})
    refuse_original("wrong_original_issuer_key", "OpenSSL operation failed", pin=identity | {"issuer": pins["operator"]})
    signed_original["record"]["markdown"] += "\nChanged after signing."
    altered_payload = json.dumps(signed_original, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    refuse_original("tampered_original_bundle", "OpenSSL operation failed",
                    bundle=initial_bundle | {"payload": base64.urlsafe_b64encode(altered_payload).decode("ascii").rstrip("=")})

    private_key = work / "operator-private.pem"
    subprocess.run([openssl, "genpkey", "-algorithm", "Ed25519", "-out", private_key], check=True, capture_output=True, timeout=5)
    public_der = subprocess.check_output([openssl, "pkey", "-in", private_key, "-pubout", "-outform", "DER"], timeout=5)
    pinned_operator = base64.urlsafe_b64encode(public_der).decode("ascii").rstrip("=")
    new_pins = {**pins, "operator": pinned_operator}
    pins_file = save(work / "pins.json", new_pins)

    def sign_stage(row, changed=None):
        observation = decode(row["operator_receipt"])
        observation.pop("evidence_sha256")
        if changed:
            observation.update(changed)
        captured = {"issuer_bundle": row["issuer_bundle"], "witnesses": row["witnesses"], "observation": observation}
        return {key: value for key, value in captured.items() if key != "observation"} | {
            "operator_receipt": invoke("sign", pins_file, save(work / "captured.json", captured), private_key)}

    actively_captured = {**packet, "receipts": [sign_stage(row) for row in packet["receipts"]]}
    assert invoke("verify", pins_file, save(work / "case.json", actively_captured)) == original

    def denied(name, data, anchors=None):
        path = save(work / "check-pins.json", anchors or new_pins)
        invoke("verify", path, save(work / "case.json", data), accepted=False)
        controls[name] = "rejected"

    changed_branch = deepcopy(actively_captured)
    changed_branch["receipts"][2] = sign_stage(packet["receipts"][2], {"previous_commitment": "a" * 64})
    denied("different_predecessor_validly_signed_by_operator", changed_branch)
    changed_store = deepcopy(actively_captured)
    changed_store["receipts"][1], changed_store["receipts"][2] = changed_store["receipts"][2], changed_store["receipts"][1]
    denied("reordered_corrections", changed_store)
    denied("wrong_original_anchor", actively_captured, {**new_pins, "initial_commitment": "c" * 64})
    denied("wrong_operator_key", actively_captured, {**new_pins, "operator": pins["operator"]})
    denied("wrong_issuer_key", actively_captured, {**new_pins, "issuer": pins["operator"]})
    denied("issuer_reused_as_operator", actively_captured, {**new_pins, "operator": new_pins["issuer"]})
    tampered = deepcopy(actively_captured)
    signed_bundle = tampered["receipts"][2]["issuer_bundle"]
    row = decode(signed_bundle)
    row["record"]["markdown"] += "\nMutated"
    raw = json.dumps(row, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    signed_bundle["payload"] = base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")
    denied("mutated_markdown", tampered)
    older_witness = deepcopy(actively_captured)
    older_witness["receipts"][2]["witnesses"][0] = older_witness["receipts"][1]["witnesses"][0]
    denied("replayed_witness", older_witness)
    missing = {**actively_captured, "receipts": actively_captured["receipts"][1:]}
    denied("missing_import", missing)
    denied("wrong_challenge", actively_captured, {**new_pins, "challenges": [*new_pins["challenges"][:2], "d" * 32]})
    stale = deepcopy(packet["receipts"][2])
    stale["witnesses"] = [stale["witnesses"][0], stale["witnesses"][1], None, None]
    missing_quorum = deepcopy(actively_captured)
    missing_quorum["receipts"][2] = sign_stage(stale)
    denied("insufficient_witness_approvals_validly_signed_by_operator", missing_quorum)

print(json.dumps({"verified": original["stages"], "independent_original_inspection": True, "operator_signing_and_verification": True,
                  "controls": controls}, separators=(",", ":")))
