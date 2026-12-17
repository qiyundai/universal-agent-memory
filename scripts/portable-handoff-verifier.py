import argparse
import base64
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path


MIB = 1024 * 1024
MAX_SAFE_INTEGER = (1 << 53) - 1
ECMASCRIPT_WHITESPACE = '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'
ED25519_SPKI_PREFIX = bytes.fromhex('302a300506032b6570032100')
TRANSITION_FIELDS = ('version', 'issuer', 'issuer_key', 'from_epoch', 'to_epoch', 'from_policy', 'to_policy', 'snapshot')
CHECKPOINT_FIELDS = ('version', 'issuer', 'issuer_key', 'records')


class WireError(Exception):
    pass


class DependencyError(Exception):
    pass


def require(condition, reason):
    if not condition:
        raise WireError(reason)


def parse_integer(raw):
    require(raw != '-0' and len(raw.lstrip('-')) <= 16, 'invalid JSON integer')
    value = int(raw)
    require(abs(value) <= MAX_SAFE_INTEGER, 'invalid JSON integer')
    return value


def reject_number(_raw):
    raise WireError('invalid JSON number')


def unique_object(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs), 'duplicate JSON object key')
    return result


def parse_json(raw):
    try:
        return json.loads(raw.decode('utf-8'), object_pairs_hook=unique_object, parse_int=parse_integer,
                          parse_float=reject_number, parse_constant=reject_number)
    except (UnicodeError, json.JSONDecodeError, RecursionError) as error:
        raise WireError('invalid UTF-8 JSON') from error


def read_json(path, limit):
    with path.open('rb') as stream:
        raw = stream.read(limit + 1)
    require(len(raw) <= limit, 'JSON fixture exceeds its file size limit')
    return parse_json(raw)


def canonical_json(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode('utf-8')


def fields(value, names):
    require(isinstance(value, dict) and value.keys() == set(names), 'unexpected JSON fields')
    return {name: value[name] for name in names}


def valid_text(value, limit):
    if not isinstance(value, str) or not value.strip(ECMASCRIPT_WHITESPACE) or '\0' in value:
        return False
    try:
        return len(value.encode('utf-16-le')) <= 2 * limit
    except UnicodeError:
        return False


def integer(value, minimum, maximum=MAX_SAFE_INTEGER):
    return type(value) is int and minimum <= value <= maximum


def hex_digest(value):
    return isinstance(value, str) and re.fullmatch(r'[0-9a-f]{64}', value) is not None


def base64url(value):
    return base64.urlsafe_b64encode(value).decode('ascii').rstrip('=')


def unbase64url(value, limit, size=None):
    require(isinstance(value, str) and 0 < len(value) <= limit and len(value) % 4 != 1 and
            re.fullmatch(r'[A-Za-z0-9_-]+', value), 'invalid base64url')
    raw = base64.urlsafe_b64decode(value + '=' * (-len(value) % 4))
    require((size is None or len(raw) == size) and base64url(raw) == value, 'noncanonical base64url')
    return raw


def pinned_key(value):
    der = unbase64url(value, 59, 44)
    require(der.startswith(ED25519_SPKI_PREFIX), 'expected a pinned Ed25519 SPKI key')
    return base64url(hashlib.sha256(der).digest()), der


class OpenSSL:
    def __init__(self, command, directory):
        self.command = command
        self.directory = directory

    def verify(self, key, message, signature):
        (self.directory / 'key.der').write_bytes(key)
        (self.directory / 'message').write_bytes(message)
        (self.directory / 'signature').write_bytes(signature)
        completed = subprocess.run(
            [self.command, 'pkeyutl', '-verify', '-pubin', '-keyform', 'DER', '-inkey', 'key.der',
             '-rawin', '-in', 'message', '-sigfile', 'signature'], cwd=self.directory,
            stdin=subprocess.DEVNULL, capture_output=True, timeout=10, check=False,
        )
        outcome = completed.returncode, completed.stdout.strip()
        if outcome == (0, b'Signature Verified Successfully'):
            return True
        if outcome == (1, b'Signature Verification Failure'):
            return False
        raise DependencyError('OpenSSL pkeyutl Ed25519 verification failed to run')

    def self_test(self):
        public = ED25519_SPKI_PREFIX + bytes.fromhex('3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c')
        signature = bytes.fromhex('92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da'
                                  '085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00')
        if not self.verify(public, b'r', signature) or self.verify(public, b'v', signature):
            raise DependencyError('OpenSSL failed its Ed25519 verification self-test')


def openssl_candidates(override):
    path = shutil.which(override or 'openssl')
    if path:
        yield Path(path).resolve()
    if override is None and os.name == 'nt':
        git = shutil.which('git')
        if git:
            native = Path(git).resolve().parent.parent / 'mingw64' / 'bin' / 'openssl.exe'
            if native.is_file() and (not path or native != Path(path).resolve()):
                yield native


def open_openssl(override, directory):
    for command in openssl_candidates(override):
        openssl = OpenSSL(command, directory)
        try:
            openssl.self_test()
        except (OSError, subprocess.TimeoutExpired, DependencyError):
            continue
        return openssl
    raise DependencyError('No working OpenSSL with pkeyutl Ed25519 verification was found')


def checkpoint(payload, issuer, issuer_key):
    raw = unbase64url(payload, 128 * 1024)
    parsed = fields(parse_json(raw), CHECKPOINT_FIELDS)
    version, records = parsed['version'], parsed['records']
    require(integer(version, 1, 2), 'invalid checkpoint version')
    require((parsed['issuer'], parsed['issuer_key']) == (issuer, issuer_key), 'checkpoint issuer pin mismatch')
    require(isinstance(records, list) and 1 <= len(records) <= 100, 'invalid checkpoint record count')
    row_fields = ('record_id', 'revision') if version == 1 else ('record_id', 'revision', 'commitment')
    parsed['records'] = [fields(value, row_fields) for value in records]
    ids = set()
    for row in parsed['records']:
        record_id, revision, commitment = row['record_id'], row['revision'], row.get('commitment')
        require(valid_text(record_id, 128) and record_id not in ids, 'invalid or duplicate checkpoint record ID')
        require(integer(revision, 1) and (commitment is None or hex_digest(commitment)), 'invalid checkpoint record')
        ids.add(record_id)
    require(canonical_json(parsed) == raw, 'noncanonical checkpoint JSON')
    return version, parsed['records']


def merge_checkpoint(merged, records):
    for row in records:
        record_id, revision, commitment = row['record_id'], row['revision'], row.get('commitment')
        previous = merged.get(record_id)
        if previous is None or revision > previous[0]:
            merged[record_id] = (revision, commitment, False)
        elif revision == previous[0] and commitment is not None and not previous[2] and commitment != previous[1]:
            conflict = previous[1] is not None
            merged[record_id] = (revision, None if conflict else commitment, conflict)


def staged_snapshot(openssl, pages, issuer, issuer_key, key):
    require(isinstance(pages, list) and pages, 'missing checkpoint pages')
    merged = {}
    seen = {}
    bytes_staged = 0
    for page in pages:
        require(isinstance(page, list), 'invalid checkpoint page')
        envelopes = [fields(value, ('payload', 'signature')) for value in page]
        require(all(isinstance(value['payload'], str) for value in envelopes), 'invalid checkpoint envelope')
        require(sum(len(value['payload']) for value in envelopes) <= MIB, 'checkpoint page exceeds its payload limit')
        for envelope in envelopes:
            payload = envelope['payload']
            signature = unbase64url(envelope['signature'], 86, 64)
            if seen.get(payload) == signature:
                continue
            version, records = checkpoint(payload, issuer, issuer_key)
            require(openssl.verify(key, f'uam-revision-checkpoint-v{version}.{payload}'.encode('ascii'), signature),
                    'invalid checkpoint signature')
            if payload not in seen:
                bytes_staged += len(payload)
                require(len(seen) < 1024 and bytes_staged <= 32 * MIB, 'checkpoint transfer exceeds its payload limit')
                merge_checkpoint(merged, records)
            seen[payload] = signature

    scope = canonical_json({'issuer': issuer, 'issuer_key': issuer_key})[:-1]
    digest = hashlib.sha256(b'uam-witness-snapshot-v1.' + scope + b',"records":[')
    separator = b''
    for record_id in sorted(merged, key=str.encode):
        revision, commitment, conflict = merged[record_id]
        digest.update(separator + canonical_json(dict(record_id=record_id, revision=revision, commitment=commitment, conflict=conflict)))
        separator = b','
    digest.update(b']}')
    return digest.hexdigest(), len(merged)


def witness_roster(value, issuer_key, epoch, policy):
    roster = fields(value, ('epoch', 'max_faults', 'public_keys'))
    require(integer(roster['epoch'], 0) and roster['epoch'] == epoch, 'handoff epoch does not match pinned roster')
    public_keys, faults = roster['public_keys'], roster['max_faults']
    require(isinstance(public_keys, list) and 1 <= len(public_keys) <= 16 and integer(faults, 0, len(public_keys) - 1),
            'invalid pinned witness roster')
    keys = dict(pinned_key(value) for value in public_keys)
    require(len(keys) == len(public_keys) and issuer_key not in keys, 'duplicate or issuer key in pinned witness roster')
    require(hashlib.sha256(canonical_json([sorted(keys), faults])).hexdigest() == policy, 'witness policy pin mismatch')
    return keys, (len(keys) + faults) // 2 + 1


def quorum(openssl, proofs, roster, role, payload):
    keys, required = roster
    require(isinstance(proofs, list) and len(proofs) <= 16, 'invalid witness proof list')
    matched = set()
    message = f'uam-witness-handoff-{role}-v1.{payload}'.encode('ascii')
    for value in proofs:
        proof = fields(value, ('fingerprint', 'envelope'))
        fingerprint = proof['fingerprint']
        unbase64url(fingerprint, 43, 32)
        envelope = fields(proof['envelope'], ('payload', 'signature'))
        unbase64url(envelope['payload'], 4096)
        signature = unbase64url(envelope['signature'], 86, 64)
        key = keys.get(fingerprint)
        if key is None or fingerprint in matched or envelope['payload'] != payload:
            continue
        if openssl.verify(key, message, signature):
            matched.add(fingerprint)
    require(len(matched) >= required, f'{role} witness quorum is missing')
    return len(matched)


def verify_handoff(openssl, pins, handoff):
    pins = fields(pins, ('issuer', 'issuer_spki', 'from', 'to'))
    handoff = fields(handoff, ('transition', 'pages', 'retirement', 'installation'))
    issuer = pins['issuer']
    require(valid_text(issuer, 256), 'invalid pinned issuer')
    issuer_key, key = pinned_key(pins['issuer_spki'])
    transition = fields(handoff['transition'], TRANSITION_FIELDS)
    require(integer(transition['version'], 1, 1) and (transition['issuer'], transition['issuer_key']) == (issuer, issuer_key),
            'handoff issuer pin or version mismatch')
    from_epoch, to_epoch = transition['from_epoch'], transition['to_epoch']
    require(integer(from_epoch, 0) and integer(to_epoch, 1) and to_epoch == from_epoch + 1, 'invalid handoff epoch transition')
    from_policy, to_policy, digest = transition['from_policy'], transition['to_policy'], transition['snapshot']
    require(all(hex_digest(value) for value in (from_policy, to_policy, digest)) and from_policy != to_policy, 'invalid handoff digest')
    predecessor = witness_roster(pins['from'], issuer_key, from_epoch, from_policy)
    successor = witness_roster(pins['to'], issuer_key, to_epoch, to_policy)
    snapshot, records = staged_snapshot(openssl, handoff['pages'], issuer, issuer_key, key)
    require(snapshot == digest, 'snapshot digest mismatch')
    payload = base64url(canonical_json(transition))
    retirement = quorum(openssl, handoff['retirement'], predecessor, 'retired', payload)
    installation = quorum(openssl, handoff['installation'], successor, 'installed', payload)
    return dict(accepted=True, snapshot=snapshot, records=records, retirement=retirement, installation=installation)


def main():
    parser = argparse.ArgumentParser(description='Verify a staged handoff fixture against separately supplied public pins.')
    parser.add_argument('--openssl', metavar='PATH', help='OpenSSL executable for Ed25519 verification')
    parser.add_argument('pins', metavar='PINS_JSON', type=Path)
    parser.add_argument('handoff', metavar='HANDOFF_JSON', type=Path)
    options = parser.parse_args()
    try:
        with tempfile.TemporaryDirectory(prefix='uam-handoff-') as directory:
            openssl = open_openssl(options.openssl, Path(directory))
            result = verify_handoff(openssl, read_json(options.pins, MIB), read_json(options.handoff, 64 * MIB))
    except WireError as error:
        print(json.dumps(dict(accepted=False, reason=str(error))))
        return 1
    except (DependencyError, OSError, subprocess.TimeoutExpired):
        print('Could not read the fixture or run OpenSSL Ed25519 verification.', file=sys.stderr)
        return 2
    print(json.dumps(result))
    return 0


if __name__ == '__main__':
    sys.exit(main())
