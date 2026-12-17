import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { writeWitnessHandoffVectors } from './portable-handoff-vectors.mjs'

const packAndRun = `
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile

source, archive, *names = sys.argv[1:]
source = Path(source)
with ZipFile(archive, 'x', compression=ZIP_DEFLATED) as bundle:
    for name in names:
        entry = source / name
        if entry.is_symlink() or not entry.is_file():
            raise ValueError('Expected a regular generated fixture file')
        bundle.write(entry, name)

with TemporaryDirectory(prefix='uam-handoff-conformance-') as directory:
    with ZipFile(archive) as bundle:
        bundle.extractall(directory)
    result = subprocess.run([sys.executable, '-I', 'run.py'], cwd=directory, check=False)
    sys.exit(result.returncode)
`

const { values } = parseArgs({ options: { 'out-dir': { type: 'string' }, python: { type: 'string' } } })
const python = values.python ?? (process.platform === 'win32' ? 'python' : 'python3')
const output = values['out-dir'] ? resolve(values['out-dir']) : undefined
const generated = resolve('.generated')
await mkdir(output ? dirname(output) : generated, { recursive: true })
const directory = output ?? await mkdtemp(join(generated, 'portable-handoff-conformance-'))
if (output) await mkdir(directory)
const kit = join(directory, 'kit')
await mkdir(kit)
const suite = await writeWitnessHandoffVectors(kit)
const copies = [
  ['../docs/portable-handoff-conformance.md', 'README.md'],
  ['../LICENSE', 'LICENSE'],
  ['./portable-handoff-suite.py', 'run.py'],
  ['./portable-handoff-verifier.py', 'verify.py'],
]
await Promise.all(copies.map(([source, name]) => copyFile(new URL(source, import.meta.url), join(kit, name))))
const names = ['suite.json', suite.pins, ...suite.cases.map(({ file }) => file), ...copies.map(([, name]) => name)]
const archive = join(directory, 'portable-handoff-conformance-v1.zip')
const run = spawnSync(python, ['-I', '-c', packAndRun, kit, archive, ...names], {
  encoding: 'utf8', windowsHide: true, timeout: 120_000, maxBuffer: 1024 * 1024,
})
if (run.error) throw run.error
if (run.status !== 0) {
  throw new Error(`The unpacked conformance suite failed (${run.status}).\n${run.stdout}${run.stderr}`)
}
const report = JSON.parse(run.stdout)
if (report.passed !== true) throw new Error('The unpacked conformance suite did not report success.')
const sha256 = createHash('sha256').update(await readFile(archive)).digest('hex')
const evidence = join(directory, 'evidence.json')
await writeFile(evidence, `${JSON.stringify({ ...report, archive_sha256: sha256 }, null, 2)}\n`)
console.log(JSON.stringify({ archive, evidence, sha256, extracted_run_passed: true,
  accepted: report.results.filter(({ accepted }) => accepted).length, rejected: report.results.filter(({ accepted }) => !accepted).length }))
