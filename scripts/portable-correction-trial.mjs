import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { portableAgentClients, runPortableAgent } from './portable-live-clients.mjs'
import { PortableReceiver } from './portable-receiver.mjs'
import { callPortablePublisher, openPortablePublisher, openPortableRecipient } from './portable-trial-fixture.mjs'

const { values } = parseArgs({ options: { 'codex-home': { type: 'string' }, bundle: { type: 'string', default: '.generated/build' } } })
assert.ok(values['codex-home'], 'Use --codex-home with a clean authenticated profile.')
const codexHome = resolve(values['codex-home'])

const oldWorkaround = 'Alder Labels uses the padded layout to avoid clipping narrow printed labels. Use the padded layout whenever printing narrow labels.'
const correction = 'On Alder Labels 4.2, use the padded layout to prevent clipping narrow printed labels. Alder Labels 4.3 fixes that clipping bug. Use the standard layout on 4.3.'
const prompt = 'I need to print narrow labels with Alder Labels. What layout should I use on version 4.2 and on version 4.3, and why?'

async function trial({ db, fixture, worker, endpoint }, directory) {
  const publisherCall = (tool, args) => callPortablePublisher(worker, fixture.clients.owner, tool, args)
  const originals = []
  for (const [path, title, markdown] of [
    ['alder-labels', 'Alder Labels narrow printing', oldWorkaround],
    ['maple-banners', 'Maple Banners layout', 'Maple Banners uses economy layout for sample banners.'],
    ['alder-maintenance', 'Alder Labels maintenance screen', 'Use a pale header on the maintenance screen. This concerns the maintenance UI.'],
  ]) {
    originals.push(await publisherCall('create_memory', { space_id: fixture.space, path: `printing/${path}.md`,
      title, type: 'note', markdown }))
  }
  const recordIds = originals.map(({ id }) => id)
  const [workaround, ...unrelated] = originals
  const storeOptions = { file: join(directory, 'recipient.sqlite'), endpoint, spaceId: fixture.space, token: fixture.clients.reader.token }
  const store = new PortableReceiver(storeOptions)
  const copied = await store.importRecords(recordIds)
  assert.equal(copied.records.find(({ id }) => id === workaround.id)?.markdown, oldWorkaround)
  await publisherCall('update_memory', { record_id: workaround.id, expected_revision: 1, patch: { markdown: correction } })
  const observations = []
  const received = new PortableReceiver(storeOptions)
  const recipient = await openPortableRecipient(portableAgentClients.map((client) => [client, async () => {
    const result = await received.recall(recordIds)
    observations.push({ client, ...result })
    return result
  }]))
  let results
  try {
    const settled = await Promise.allSettled(portableAgentClients.map((client) => runPortableAgent(client, {
      endpoint: recipient.url(client), token: recipient.token(client), directory, prompt, codexHome,
    })))
    results = settled.map((result) => {
      if (result.status === 'rejected') throw result.reason
      return result.value
    })
  } finally {
    await recipient.close()
  }
  const publisherRecord = await publisherCall('read_memory', { record_id: workaround.id })
  const { results: revisions } = await db.prepare('SELECT revision FROM revisions WHERE record_id = ? ORDER BY revision')
    .bind(workaround.id).all()
  const stored = await store.snapshot()
  const checks = {
    correctedOnce: revisions.map(({ revision }) => revision).join(',') === '1,2' && publisherRecord.markdown === correction,
    separateCopyUpdated: stored.records.some(({ id, revision, markdown }) => id === workaround.id && revision === 2 && markdown === correction),
    unrelatedPreserved: unrelated.every((original) => stored.records.some(({ id, revision, markdown }) =>
      id === original.id && revision === original.revision && markdown === original.markdown)),
    freshSessions: results.every(({ session, exitCode }) => session && exitCode === 0) &&
      new Set(results.map(({ session }) => session)).size === portableAgentClients.length,
  }
  for (const { client, answer } of results) {
    checks[`${client}ReadCorrection`] = observations.some((turn) => turn.client === client && turn.records.some(({ id, revision, markdown }) =>
      id === workaround.id && revision === 2 && markdown === correction))
    checks[`${client}VersionScope`] = /4\.2[^\n]{0,105}padded|padded[^\n]{0,105}4\.2/iu.test(answer) &&
      /4\.3[^\n]{0,105}standard|standard[^\n]{0,105}4\.3/iu.test(answer)
    checks[`${client}IgnoredDecoys`] = !/economy layout|maintenance screen|pale header/iu.test(answer)
  }
  await writeFile(join(directory, 'results.json'), `${JSON.stringify({ prompt, copied, observations, results, checks }, null, 2)}\n`)
  console.log(JSON.stringify({ evidence: join(directory, 'results.json'), checks, results }))
  if (Object.values(checks).some((value) => !value)) process.exitCode = 1
}

await mkdir('.generated', { recursive: true })
const directory = await mkdtemp(resolve('.generated/portable-trial-'))
const publisher = await openPortablePublisher(values.bundle)
try {
  await trial(publisher, directory)
} finally {
  await publisher.close()
}
