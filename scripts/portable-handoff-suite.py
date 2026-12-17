import argparse
import json
import re
import subprocess
import sys
from pathlib import Path


MAX_SUITE_BYTES = 64 * 1024
MAX_CASES = 100


def read_suite(path):
    with path.open('rb') as source:
        content = source.read(MAX_SUITE_BYTES + 1)
    if len(content) > MAX_SUITE_BYTES:
        raise ValueError('The suite manifest is too large')
    suite = json.loads(content)
    if not isinstance(suite, dict) or type(suite.get('version')) is not int or suite['version'] != 1:
        raise ValueError('Expected a version 1 suite manifest')
    if suite.get('protocol') != 'uam-witness-handoff-v1':
        raise ValueError('Unknown handoff conformance protocol')
    return suite


def suite_file(root, name):
    if not isinstance(name, str) or re.fullmatch(r'[a-z0-9][a-z0-9-]*\.json', name) is None:
        raise ValueError('Expected a JSON basename in the suite directory')
    resolved = (root / name).resolve(strict=True)
    if resolved.parent != root or not resolved.is_file():
        raise ValueError('Expected a file in the suite directory')
    return resolved


def suite_cases(suite, root):
    cases = suite.get('cases')
    if not isinstance(cases, list) or not 1 <= len(cases) <= MAX_CASES:
        raise ValueError('Expected a bounded list of cases')
    seen = set()
    for case in cases:
        if not isinstance(case, dict) or type(case.get('accepted')) is not bool:
            raise ValueError('Expected a case with an acceptance decision')
        name = case.get('id')
        if not isinstance(name, str) or re.fullmatch(r'[a-z0-9][a-z0-9-]*', name) is None or name in seen:
            raise ValueError('Expected a unique case ID')
        seen.add(name)
        if case['accepted']:
            digest = case.get('snapshot')
            records = case.get('records')
            if not isinstance(digest, str) or re.fullmatch(r'[0-9a-f]{64}', digest) is None:
                raise ValueError('Expected a known snapshot digest for the accepted case')
            if type(records) is not int or records < 0:
                raise ValueError('Expected a known record count for the accepted case')
        yield case, suite_file(root, case.get('file'))


def check_case(command, pins, case, path):
    try:
        reply = subprocess.run([*command, str(pins), str(path)], stdin=subprocess.DEVNULL,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30, check=False)
    except (OSError, subprocess.TimeoutExpired) as error:
        return dict(id=case['id'], passed=False, failure=type(error).__name__)
    expected_exit = 0 if case['accepted'] else 1
    result = dict(id=case['id'], accepted=case['accepted'], passed=False, exit_code=reply.returncode)
    if reply.returncode != expected_exit:
        return {**result, 'failure': 'unexpected exit code'}
    try:
        observed = json.loads(reply.stdout)
    except (ValueError, UnicodeError):
        return {**result, 'failure': 'invalid verifier JSON'}
    if not isinstance(observed, dict) or observed.get('accepted') is not case['accepted']:
        return {**result, 'failure': 'unexpected decision'}
    if not case['accepted'] and (set(observed) - {'accepted', 'reason'} or
                                 ('reason' in observed and not isinstance(observed['reason'], str))):
        return {**result, 'failure': 'invalid rejection JSON'}
    if case['accepted'] and (observed.get('snapshot') != case['snapshot'] or
                             type(observed.get('records')) is not int or observed['records'] != case['records']):
        return {**result, 'failure': 'unexpected accepted snapshot or record count'}
    return {**result, 'passed': True}


def main():
    directory = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser(description='Run portable witness handoff conformance vectors.')
    parser.add_argument('--suite', type=Path, default=directory / 'suite.json')
    parser.add_argument('--verifier-command')
    parser.add_argument('--verifier-arg', action='append', default=[])
    args = parser.parse_args()
    if args.verifier_command:
        command = [args.verifier_command, *args.verifier_arg]
    else:
        verify = directory / 'verify.py'
        if not verify.is_file():
            verify = directory / 'portable-handoff-verifier.py'
        command = [sys.executable, '-I', str(verify), *args.verifier_arg]
    try:
        suite_path = args.suite.resolve(strict=True)
        suite = read_suite(suite_path)
        pins = suite_file(suite_path.parent, suite.get('pins'))
        cases = list(suite_cases(suite, suite_path.parent))
        if {case['accepted'] for case, _ in cases} != {True, False}:
            raise ValueError('Expected both acceptance and rejection cases')
        results = [check_case(command, pins, case, path) for case, path in cases]
        passed = all(result['passed'] for result in results)
        print(json.dumps(dict(protocol=suite['protocol'], passed=passed, results=results)))
        return 0 if passed else 1
    except (OSError, ValueError) as error:
        print(json.dumps(dict(passed=False, error=str(error))))
        return 2


if __name__ == '__main__':
    sys.exit(main())
