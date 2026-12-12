import hashlib
import hmac
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory, mkdtemp
from threading import Lock, Thread
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


ROOT = Path(__file__).resolve().parents[1]
SCRATCH = ROOT / '.generated' / 'portable-git-publisher'
RECEIVER = ROOT / 'scripts' / 'portable-interop-receiver.py'
ACTIVE = 'refs/heads/active'
PUBLISHED = 'refs/uam/published'
CHECKPOINT = 'refs/uam/checkpoint'
NOTE = '64df5c3e-02e0-4d55-8a38-e7a40fdf77be'
DECOY = '8fa4e454-d421-4a89-849c-f3ee023fb15a'
NOT_IMPORTED = 'aa377955-6552-4922-965a-de3e2f861796'
SPACE = '56bbc197-5344-487f-b45b-3ae5b4f6d0d0'
RECORDS = {NOTE: ('request-cookies.md', 'Next.js request cookies'),
           DECOY: ('headers.md', 'Unchanged decoy'), NOT_IMPORTED: ('draft.md', 'Never imported')}
MARKDOWN = (
    '## Next.js 14\n\nCall `cookies()` synchronously.\n\n[Version 14 reference](https://nextjs.org/docs/14/app/api-reference/functions/cookies)\n',
    '## Next.js 15\n\nUse `await cookies()`. Synchronous access continues temporarily for compatibility.\n\n'
    '[Version 15 upgrade guide](https://nextjs.org/docs/15/app/guides/upgrading/version-15#cookies)\n',
    '## Next.js 16\n\nUse `await cookies()`. Synchronous access was removed.\n\n'
    '[Version 16 upgrade guide](https://nextjs.org/docs/app/guides/upgrading/version-16#async-request-apis-breaking-change)\n',
)
CHILD_ENV = {name: os.environ[name] for name in ('PATH', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP')
             if name in os.environ}
GIT_ENV = {**CHILD_ENV, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': os.devnull,
           'GIT_TERMINAL_PROMPT': '0', 'GIT_AUTHOR_NAME': 'Local Git publisher', 'GIT_AUTHOR_EMAIL': 'fixture@example.invalid',
           'GIT_COMMITTER_NAME': 'Local Git publisher', 'GIT_COMMITTER_EMAIL': 'fixture@example.invalid'}
GIT = shutil.which('git')


def digest(data):
    return hashlib.sha256(data).hexdigest()


def git(repo, *arguments, missing_ok=False):
    result = subprocess.run([GIT, '-c', 'core.hooksPath=' + str(repo / '.git' / 'unused-hooks'), '--no-replace-objects', *arguments],
                            cwd=repo, env=GIT_ENV, capture_output=True, timeout=10, check=False)
    if missing_ok and result.returncode == 1 and not result.stderr:
        return None
    result.check_returncode()
    return result.stdout


def commit(repo, title, files):
    for path, body in files.items():
        (repo / path).write_bytes(body.encode('utf-8'))
    git(repo, 'add', '--', *files)
    git(repo, 'commit', '--no-gpg-sign', '-m', title)
    return git(repo, 'rev-parse', 'HEAD').decode().strip()


def current(repo, head, record_id):
    row = {'record_id': record_id, 'status': 'unavailable'}
    if not head or record_id not in RECORDS:
        return row, None
    path, title = RECORDS[record_id]
    history = git(repo, 'log', '--first-parent', '--format=%H', head, '--', path).decode().splitlines()
    paths = git(repo, 'ls-tree', '--name-only', head, '--', path).decode().splitlines()
    if not history or paths != [path]:
        return row, None
    markdown = git(repo, 'cat-file', 'blob', f'{head}:{path}').decode('utf-8')
    revision = len(history)
    record = {'id': record_id, 'space_id': SPACE, 'path': path, 'title': title, 'markdown': markdown,
              'revision': revision, 'status': 'active'}
    return {'record_id': record_id, 'status': 'available', 'revision': revision}, record


def read_tip(repo, ref):
    value = git(repo, 'rev-parse', '--verify', '--quiet', ref + '^{commit}', missing_ok=True)
    return value.decode().strip() if value else None


def publisher_snapshot(repo):
    head = read_tip(repo, ACTIVE)
    published = read_tip(repo, PUBLISHED)
    if head and head != published:
        lineage = git(repo, 'rev-list', '--first-parent', head).decode().splitlines()
        if not published or published in lineage:
            git(repo, 'update-ref', PUBLISHED, head, published or '0' * len(head))
            published = head
    return head, published


def transfer_commit(source, destination, ref, expected):
    with TemporaryDirectory(dir=source.parent) as directory:
        bundle = Path(directory) / 'objects.bundle'
        git(source, 'bundle', 'create', str(bundle), ref)
        heads = git(source, 'bundle', 'list-heads', str(bundle)).decode().splitlines()
        if heads != [f'{expected} {ref}']:
            raise ValueError('Bundle does not identify the expected commit')
        git(destination, 'bundle', 'unbundle', str(bundle))


def has_commit(repo, oid):
    try:
        git(repo, 'cat-file', '-e', oid + '^{commit}')
    except subprocess.CalledProcessError:
        return False
    return True


def advance_checkpoint(checkpoint, repo, observed):
    prior = read_tip(checkpoint, CHECKPOINT)
    lineage = git(repo, 'rev-list', '--first-parent', observed).decode().splitlines()
    if prior and prior not in lineage:
        raise ValueError('The proposed commit does not extend the checkpoint')
    transfer_commit(repo, checkpoint, ACTIVE, observed)
    git(checkpoint, 'update-ref', CHECKPOINT, observed, prior or '0' * len(observed))


def recover_snapshot(repo, checkpoint):
    anchor = read_tip(checkpoint, CHECKPOINT)
    if not anchor:
        return None, None
    local = read_tip(repo, PUBLISHED)
    if local != anchor:
        if not has_commit(repo, anchor):
            transfer_commit(checkpoint, repo, CHECKPOINT, anchor)
        git(repo, 'update-ref', PUBLISHED, anchor, local or '0' * len(anchor))
    return read_tip(repo, ACTIVE), anchor


def publisher(repo, bearer, traffic, snapshot=publisher_snapshot, port=0):
    pin_lock = Lock()

    class Endpoint(BaseHTTPRequestHandler):
        def log_message(self, *_):
            return

        def reply(self, status, body):
            data = json.dumps(body, ensure_ascii=False).encode('utf-8')
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_POST(self):
            auth = self.headers.get('Authorization', '')
            if self.path != '/mcp' or not hmac.compare_digest(auth, 'Bearer ' + bearer):
                self.reply(403, {})
                return
            try:
                size = int(self.headers.get('Content-Length', '0'))
                if not 0 < size <= 32_768:
                    raise ValueError
                request = json.loads(self.rfile.read(size))
                params = request['params']
                args = params['arguments']
                ids = args['record_ids']
                if (request['jsonrpc'] != '2.0' or request['method'] != 'tools/call' or params['name'] != 'check_memory_revisions'
                        or args['space_id'] != SPACE or not 0 < len(ids) <= 100 or len(ids) != len(set(ids))):
                    raise ValueError
                known = {row['record_id']: row['revision'] for row in args.get('known_revisions', [])}
                with pin_lock:
                    head, published = snapshot(repo)
                rows = []
                for record_id in ids:
                    row, record = current(repo, head, record_id)
                    if record and head != published and current(repo, published, record_id)[1] != record:
                        row, record = {'record_id': record_id, 'status': 'unavailable'}, None
                    if record and known.get(record_id, 0) < record['revision']:
                        row['record'] = record
                    rows.append(row)
                summary = [{**{key: value for key, value in row.items() if key != 'record'}, 'has_body': 'record' in row} for row in rows]
                traffic.append({'head': head, 'ids': ids, 'known': known, 'result': summary})
                self.reply(200, {'jsonrpc': '2.0', 'id': request['id'], 'result': {'structuredContent': {'records': rows}}})
            except (ValueError, KeyError, TypeError, subprocess.SubprocessError):
                self.reply(400, {})

    return ThreadingHTTPServer(('127.0.0.1', port), Endpoint)


def run():
    assert GIT is not None
    SCRATCH.mkdir(parents=True, exist_ok=True)
    work = Path(mkdtemp(prefix='run-', dir=SCRATCH))
    repo = work / 'publisher'
    repo.mkdir()
    git(repo, 'init', '--quiet', '--template=', '--initial-branch=active')
    assert git(repo, 'remote') == b''
    note_path = RECORDS[NOTE][0]
    decoy_path = RECORDS[DECOY][0]
    decoy = 'This verified Markdown note never changes.\n'
    first = commit(repo, 'Add original Markdown notes', {note_path: MARKDOWN[0], decoy_path: decoy, RECORDS[NOT_IMPORTED][0]: 'Not imported.\n'})
    bearer = uuid.uuid4().hex + uuid.uuid4().hex
    traffic = []
    snapshots = []
    service = publisher(repo, bearer, traffic)
    thread = Thread(target=service.serve_forever, daemon=True)
    thread.start()
    endpoint = f'http://127.0.0.1:{service.server_port}/mcp'
    state = work / 'receiver.sqlite'
    port = service.server_port

    def receive(phase, operation, ids, records, unavailable, expected_requests=1, grant=bearer, target=state):
        start = len(traffic)
        request = {'api_version': 1, 'operation': operation, 'file': str(target), 'record_ids': ids,
                   'publisher': {'endpoint': endpoint, 'space_id': SPACE, 'bearer': grant}}
        process = subprocess.run([sys.executable, str(RECEIVER)], input=json.dumps(request).encode('utf-8'),
                                 env=CHILD_ENV, capture_output=True, timeout=15, check=True)
        assert not process.stderr and bearer.encode() not in process.stdout
        reply = json.loads(process.stdout)
        assert reply == {'records': records, 'unavailable': unavailable}, (phase, reply)
        assert len(traffic) - start == expected_requests
        snapshots.append({'phase': phase, 'operation': operation,
                          'records': [{'record_id': row['id'], 'revision': row['revision'],
                                       'markdown_sha256': digest(row['markdown'].encode('utf-8'))} for row in reply['records']],
                          'unavailable': unavailable, 'wire': traffic[start:]})

    def record(record_id, revision, body):
        path, title = RECORDS[record_id]
        return {'id': record_id, 'space_id': SPACE, 'path': path, 'title': title, 'markdown': body,
                'revision': revision, 'status': 'active'}

    unchanged = record(DECOY, 1, decoy)
    ids = [NOTE, DECOY, NOT_IMPORTED]
    expected = [record(NOTE, index, body) for index, body in enumerate(MARKDOWN, start=1)]
    try:
        receive('before-import', 'recall', ids, [], ids, 0)
        receive('initial-import', 'import', [NOTE, DECOY], [expected[0], unchanged], [])
        unrelated = commit(repo, 'Add independent repository documentation', {'repository.md': '# Repository context\n'})
        receive('unrelated-commit', 'recall', ids, [expected[0], unchanged], [NOT_IMPORTED])
        assert not any(row['has_body'] for row in traffic[-1]['result'])
        second = commit(repo, 'Correct Markdown for Next.js 15', {note_path: MARKDOWN[1]})
        receive('first-correction', 'recall', ids, [expected[1], unchanged], [NOT_IMPORTED])
        assert [row['has_body'] for row in traffic[-1]['result']] == [True, False]
        third = commit(repo, 'Correct Markdown for Next.js 16', {note_path: MARKDOWN[2]})
        receive('second-correction', 'recall', ids, [expected[2], unchanged], [NOT_IMPORTED])
        assert [row['has_body'] for row in traffic[-1]['result']] == [True, False]
        receive('quiet-reopen', 'recall', ids, [expected[2], unchanged], [NOT_IMPORTED])
        assert not any(row['has_body'] for row in traffic[-1]['result'])
        git(repo, 'switch', '-c', 'alternate', second)
        alternate_body = '## Next.js 16 fork\n\nA different correction on a competing branch.\n'
        alternate = commit(repo, 'Alternate third revision', {note_path: alternate_body})
        assert alternate != third and current(repo, alternate, NOTE)[0]['revision'] == 3
        git(repo, 'update-ref', ACTIVE, alternate, third)
        receive('rewritten-ref', 'recall', ids, [unchanged], [NOTE, NOT_IMPORTED])
        receive('fresh-store-on-rewritten-ref', 'import', [NOTE, DECOY], [unchanged], [NOTE], target=work / 'fork-fresh.sqlite')
        assert read_tip(repo, PUBLISHED) == third
        git(repo, 'update-ref', ACTIVE, third, alternate)
        receive('published-ref-restored', 'recall', ids, [expected[2], unchanged], [NOT_IMPORTED])
        git(repo, 'update-ref', 'refs/heads/retained', third)
        git(repo, 'update-ref', ACTIVE, second, third)
        receive('ref-rewound', 'recall', ids, [unchanged], [NOTE, NOT_IMPORTED])
        assert traffic[-1]['result'][0] == {'record_id': NOTE, 'status': 'unavailable', 'has_body': False}
        git(repo, 'update-ref', ACTIVE, third, second)
        receive('ref-restored', 'recall', ids, [expected[2], unchanged], [NOT_IMPORTED])
        git(repo, 'update-ref', '-d', ACTIVE, third)
        receive('ref-missing', 'recall', ids, [], ids)
        assert traffic[-1]['head'] is None and traffic[-1]['result'] == [
            {'record_id': record_id, 'status': 'unavailable', 'has_body': False} for record_id in (NOTE, DECOY)]
        with sqlite3.connect(state) as db:
            assert db.execute('SELECT revision, body IS NULL FROM adapter_copies WHERE record_id = ?', (NOTE,)).fetchone() == (3, 1)
        git(repo, 'update-ref', ACTIVE, third)
        receive('ref-restored-after-missing', 'recall', ids, [expected[2], unchanged], [NOT_IMPORTED])
        receive('wrong-grant', 'recall', ids, [], ids, 0, grant='wrong-grant-for-fixture')
    finally:
        service.shutdown()
        service.server_close()
        thread.join(timeout=2)

    receive('publisher-offline', 'recall', ids, [], ids, 0)
    with sqlite3.connect(state) as db:
        assert db.execute('SELECT revision, body IS NOT NULL FROM adapter_copies WHERE record_id = ?', (NOTE,)).fetchone() == (3, 1)

    checkpoint = work / 'checkpoint.git'
    checkpoint.mkdir()
    git(checkpoint, 'init', '--bare', '--quiet', '--template=')
    advance_checkpoint(checkpoint, repo, third)
    restored = work / 'restored-publisher'
    restored.mkdir()
    git(restored, 'init', '--quiet', '--template=', '--initial-branch=active')
    transfer_commit(repo, restored, 'refs/heads/alternate', alternate)
    git(restored, 'update-ref', ACTIVE, alternate)
    assert read_tip(restored, PUBLISHED) is None and not has_commit(restored, third)

    recovery = publisher(restored, bearer, traffic, snapshot=lambda source: recover_snapshot(source, checkpoint), port=port)
    recovery_thread = Thread(target=recovery.serve_forever, daemon=True)
    recovery_thread.start()
    try:
        git(checkpoint, 'update-ref', '-d', CHECKPOINT, third)
        receive('fresh-without-checkpoint', 'import', [NOTE, DECOY], [], [NOTE, DECOY], target=work / 'without-checkpoint.sqlite')
        assert read_tip(restored, PUBLISHED) is None
        git(checkpoint, 'update-ref', CHECKPOINT, third, '0' * len(third))
        try:
            advance_checkpoint(checkpoint, restored, alternate)
        except ValueError:
            pass
        else:
            raise AssertionError('Checkpoint accepted the competing history')
        receive('fresh-with-restored-checkpoint', 'import', [NOTE, DECOY], [unchanged], [NOTE], target=work / 'restored-checkpoint.sqlite')
        assert read_tip(restored, PUBLISHED) == third and has_commit(restored, third)
        receive('existing-with-restored-checkpoint', 'recall', ids, [unchanged], [NOTE, NOT_IMPORTED])
        git(restored, 'update-ref', ACTIVE, third, alternate)
        receive('fresh-on-restored-history', 'import', [NOTE, DECOY], [expected[2], unchanged], [], target=work / 'restored-history.sqlite')
        receive('existing-on-restored-history', 'recall', ids, [expected[2], unchanged], [NOT_IMPORTED])

        git(restored, 'switch', 'active')
        fourth_body = '# Next.js 16\n\nUse `await cookies()` in this handler.\n'
        fourth = commit(restored, 'Correction after publisher recovery', {note_path: fourth_body})
        receive('fresh-before-checkpoint-advance', 'import', [NOTE, DECOY], [unchanged], [NOTE], target=work / 'unpublished-fourth.sqlite')
        advance_checkpoint(checkpoint, restored, fourth)
        receive('correction-after-checkpoint-advance', 'recall', ids, [record(NOTE, 4, fourth_body), unchanged], [NOT_IMPORTED])
        assert read_tip(restored, PUBLISHED) == fourth
    finally:
        recovery.shutdown()
        recovery.server_close()
        recovery_thread.join(timeout=2)

    assert all(NOT_IMPORTED not in exchange['ids'] for exchange in traffic)
    for revision, oid in enumerate((first, second, third)):
        assert git(repo, 'cat-file', 'blob', f'{oid}:{note_path}') == MARKDOWN[revision].encode('utf-8')
    evidence = {'git': git(repo, '--version').decode().strip(), 'python': sys.version.split()[0],
                'source_transport': 'local Git CLI object/ref reads at one frozen commit; authenticated loopback HTTP JSON-RPC to Python receiver',
                'receiver_sha256': digest(RECEIVER.read_bytes()), 'trial_sha256': digest(Path(__file__).read_bytes()),
                'commit_ids': [first, second, third], 'unrelated_commit': unrelated, 'alternate_revision_3': alternate,
                'published_ref': read_tip(repo, PUBLISHED), 'recovered_commit': third, 'post_recovery_revision_4': fourth,
                'external_checkpoint': read_tip(checkpoint, CHECKPOINT), 'operations': snapshots}
    target = work / 'evidence.json'
    target.write_text(json.dumps(evidence, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(json.dumps({'evidence': str(target), 'source_revisions': [1, 2, 3], 'commits': evidence['commit_ids'],
                      'receiver_requests': len(traffic), 'rewind_withheld': True, 'rewritten_ref_withheld': True,
                      'missing_ref_withheld': True, 'offline_withheld': True, 'checkpoint_recovered_commit': third,
                      'post_recovery_revision': 4}))


if __name__ == '__main__':
    run()
