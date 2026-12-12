import argparse
from contextlib import closing
from datetime import datetime
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import socket
import ssl
import subprocess
import sys
from threading import Timer
from time import monotonic
from urllib.parse import urlsplit

from receipt import (MAX_FILE, ReceiptError, approvals, compact, is_hex, is_revision, issuer_domain,
                     issuer_record, read_json, require, sha, shape, sign_receipt, trusted, verify)


RESPONSE_LIMIT = 1024 * 1024 + 1024
NETWORK_TIMEOUT = 5
CAPTURE_ERRORS = (OSError, ValueError, TypeError, KeyError, OverflowError, RecursionError,
                  http.client.HTTPException, subprocess.SubprocessError)


def read_input(path):
    require(path.is_file(), "expected a regular input file")
    with path.open("rb") as handle:
        raw = handle.read(MAX_FILE + 1)
    require(len(raw) <= MAX_FILE, "file too large")
    return read_json(raw)


def service(value, route):
    value = shape(value, ("endpoint", "bearer_env"))
    endpoint, name = value["endpoint"], value["bearer_env"]
    require(type(endpoint) is str and len(endpoint) <= 2048 and endpoint.startswith("https://") and
            re.fullmatch(r"[!-~]+", endpoint) and not any(char in endpoint for char in "\\?#"),
            "expected an explicit HTTPS service URL")
    address = urlsplit(endpoint)
    host, port = address.hostname, address.port
    require(host and (port is None or 1 <= port <= 65535) and address.path == route and
            address.username is None and address.password is None, "unexpected HTTPS service route")
    authority = f"[{host}]" if ":" in host else host
    require(address.netloc.lower() == authority + (f":{port}" if port is not None else ""), "invalid HTTPS authority")
    require(type(name) is str and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,127}", name), "invalid bearer environment name")
    token = os.environ.get(name, "")
    require(len(token) <= 4096 and re.fullmatch(r"[A-Za-z0-9._~+/-]+=*", token), "missing or invalid reader bearer")
    return host, port, route, token


def interrupt(transport):
    try:
        transport.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass


def post(config, data, tls):
    host, port, path, token = config
    headers = {"Content-Type": "application/json", "Accept": "application/json",
               "Accept-Encoding": "identity", "Authorization": "Bearer " + token}
    with closing(http.client.HTTPSConnection(host, port, context=tls, timeout=NETWORK_TIMEOUT)) as connection:
        started = monotonic()
        connection.connect()
        remaining = NETWORK_TIMEOUT - (monotonic() - started)
        require(remaining > 0, "service deadline exceeded")
        timer = Timer(remaining, interrupt, (connection.sock,))
        timer.daemon = True
        timer.start()
        try:
            connection.request("POST", path, body=compact(data), headers=headers)
            with connection.getresponse() as response:
                require(response.status == 200, "service request refused")
                require(re.fullmatch(r'application/json(?:\s*;\s*charset=(?:utf-8|"utf-8"))?',
                                     response.getheader("Content-Type", ""), re.IGNORECASE) and
                        response.getheader("Content-Encoding", "identity").lower() == "identity",
                        "unexpected service response type")
                length = response.getheader("Content-Length")
                require(length is None or (re.fullmatch(r"[0-9]{1,10}", length) and int(length) <= RESPONSE_LIMIT),
                        "service response too large")
                raw = response.read(RESPONSE_LIMIT + 1)
                require(len(raw) <= RESPONSE_LIMIT, "service response too large")
                return read_json(raw)
        finally:
            timer.cancel()


def observe(observation, pins):
    names = ("nonce", "recorded_at", "previous_revision", "previous_commitment", "stale_recall", "recall", "applicability")
    observation = shape(observation, names)
    nonce, recorded_at = observation["nonce"], observation["recorded_at"]
    require(nonce in pins["challenges"], "unknown operator challenge")
    require(type(recorded_at) is str and datetime.fromisoformat(recorded_at).utcoffset() is not None,
            "observation timestamp requires an offset")
    require(len(compact(observation["applicability"])) <= 4096, "applicability observation too large")
    fields = ("records", "unavailable", "complete")
    recall = shape(observation["recall"], fields)
    require(recall["complete"] is True and recall["unavailable"] == [] and
            type(recall["records"]) is list and len(recall["records"]) == 1, "expected one complete recalled record")
    revision, commitment, stale = (observation[name] for name in ("previous_revision", "previous_commitment", "stale_recall"))
    if nonce == pins["challenges"][0]:
        require(revision is None and commitment is None and stale is None, "initial capture cannot have a predecessor")
    else:
        require(is_revision(revision) and is_hex(commitment, 64), "correction requires a predecessor")
        stale = shape(stale, fields)
        require(stale["records"] == [] and stale["unavailable"] == [pins["record_id"]] and type(stale["complete"]) is bool,
                "expected withheld predecessor recall")
    return observation, recall["records"][0]


def witness_proofs(configs, pins, issuer_key, expected, tls, openssl):
    proofs = []
    nonces = set(pins["challenges"])
    issued = set(nonces)
    for config, key in zip(configs, pins["witnesses"], strict=True):
        nonce = secrets.token_hex(16)
        while nonce in issued:
            nonce = secrets.token_hex(16)
        issued.add(nonce)
        request = {"issuer": pins["issuer_name"], "issuer_key": issuer_key, "nonce": nonce,
                   "record_ids": [pins["record_id"]]}
        try:
            entry = {"nonce": nonce, "envelope": post(config, request, tls)}
            approvals({"witnesses": [entry]}, {"witnesses": [key], "issuer_name": pins["issuer_name"], "min_approval": 1},
                      issuer_key, expected, nonces, openssl)
        except CAPTURE_ERRORS:
            entry = None
        proofs.append(entry)
    require(sum(entry is not None for entry in proofs) >= pins["min_approval"], "insufficient distinct witness approvals")
    return proofs


def capture(pins, services, observation, key, openssl, tls):
    pins, issuer_key = trusted(pins)
    services = shape(services, ("issuer", "witnesses"))
    require(type(services["witnesses"]) is list and len(services["witnesses"]) == len(pins["witnesses"]),
            "services do not match the pinned witness roster")
    issuer = service(services["issuer"], "/bundle")
    witnesses = [service(value, "/check") for value in services["witnesses"]]
    observation, recalled = observe(observation, pins)
    prior = observation["previous_revision"]
    reply = shape(post(issuer, {"record_id": pins["record_id"], "after_revision": prior or 0}, tls), ("bundle",))
    signed = reply["bundle"]
    require(signed is not None, "issuer has no matching bundle")
    bundle = verify(signed, pins["issuer"], issuer_domain, openssl)
    record, source, commitment = issuer_record(bundle)
    require(bundle["issuer"] == pins["issuer_name"] and record["id"] == pins["record_id"] and
            all(type(source[field]) is str and source[field] for field in ("endpoint", "space_id", "record_id", "witness")),
            "issuer or source binding mismatch")
    require(type(recalled) is dict and recalled.get("id") == record["id"] and
            is_revision(recalled.get("revision")) and recalled["revision"] == record["revision"] and
            type(recalled.get("markdown")) is str and recalled["markdown"] == record["markdown"],
            "recall does not match the issuer-signed record")
    if prior is None:
        require(commitment == pins["initial_commitment"], "original branch mismatch")
    else:
        require(record["revision"] > prior and commitment != observation["previous_commitment"], "correction did not advance")
    expected = {"record_id": record["id"], "revision": record["revision"], "commitment": commitment, "conflict": False}
    proofs = witness_proofs(witnesses, pins, issuer_key, expected, tls, openssl)
    recall = {name: expected[name] for name in ("record_id", "revision", "commitment")}
    recall["markdown_sha256"] = sha(recalled["markdown"].encode("utf-8"))
    captured = {"issuer_bundle": signed, "witnesses": proofs, "observation": {
        "version": 1, "nonce": observation["nonce"], "recorded_at": observation["recorded_at"],
        "store_instance": pins["instance"], "receiver_sha256": pins["receiver_sha256"], "issuer_key": issuer_key,
        "record_id": record["id"], "source_record_id": source["record_id"], "source_revision": source["revision"],
        "previous_revision": prior, "previous_commitment": observation["previous_commitment"],
        "withheld": True if prior is not None else None, "recall": recall, "applicability": observation["applicability"],
    }}
    stage = {"issuer_bundle": signed, "witnesses": proofs, "operator_receipt": sign_receipt(pins, captured, key, openssl)}
    return stage


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--openssl", default="openssl")
    parser.add_argument("--ca-file", type=Path)
    for name in ("pins", "services", "observation", "operator_key"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    try:
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        tls.load_default_certs()
        if args.ca_file is not None:
            tls.load_verify_locations(cafile=args.ca_file)
        stage = capture(read_input(args.pins), read_input(args.services), read_input(args.observation),
                        args.operator_key, args.openssl, tls)
        print(json.dumps(stage, separators=(",", ":")))
    except CAPTURE_ERRORS as error:
        print('{"accepted":false}')
        print(error if isinstance(error, ReceiptError) else type(error).__name__, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
