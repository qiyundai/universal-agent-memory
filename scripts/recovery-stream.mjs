import { createReadStream, createWriteStream } from 'node:fs'
import { mkdtemp, open, realpath, rm, stat, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import {
  loadRecoveryStatements, recoveryArchivePrefixBytes, recoveryDecryption, recoveryEncryption,
} from './recovery-format.mjs'

export const maxD1ImportBytes = 5 * 1024 ** 3
const maxD1StatementBytes = 100_000

export async function protectedDirectory(path) {
  const directory = await realpath(resolve(path))
  if (!(await stat(directory)).isDirectory()) throw new Error('Choose an existing operator-only encrypted scratch directory.')
  return directory
}

export async function withRecoveryScratch(directory, run) {
  const scratch = await mkdtemp(join(directory, 'uam-recovery-'))
  try {
    return await run(scratch)
  } finally {
    if (dirname(await realpath(scratch)) !== directory) throw new Error('Recovery scratch no longer resolves inside the selected directory.')
    await rm(scratch, { recursive: true, force: true })
  }
}

export async function protectedOutput(path, directory) {
  const output = resolve(path)
  const parent = await realpath(dirname(output))
  const inside = relative(directory, parent)
  if (isAbsolute(inside) || inside === '..' || inside.startsWith(`..${sep}`)) {
    throw new Error('Put the recovery SQL and attachment manifest inside the encrypted scratch directory.')
  }
  return join(parent, basename(output))
}

export async function writeRecoveryOutput(path, write) {
  const file = await open(path, 'wx', 0o600)
  try {
    const result = await write(file)
    await file.close()
    return result
  } catch (error) {
    await file.close().catch(() => {})
    await unlink(path)
    throw error
  }
}

function fileWriter(file, position = 0) {
  async function append(chunk) {
    let offset = 0
    while (offset < chunk.length) {
      const { bytesWritten } = await file.write(chunk, offset, chunk.length - offset, position)
      if (!bytesWritten) throw new Error('The recovery output could not be written.')
      offset += bytesWritten
      position += bytesWritten
    }
  }
  return new Writable({ write(chunk, _encoding, done) { append(chunk).then(() => done(), done) } })
}

function checkStatement(statement) {
  if (Buffer.byteLength(statement) > maxD1StatementBytes) throw new Error('A recovery SQL statement exceeds D1’s 100 KB statement limit.')
  return statement
}

async function* dataOnlyStatements(path) {
  let buffer = ''
  let cursor = 0
  let quote = ''
  let comment = ''
  for await (const chunk of createReadStream(path, { encoding: 'utf8' })) {
    buffer += chunk
    let start = 0
    for (; cursor < buffer.length - 1; cursor++) {
      const character = buffer[cursor]
      const next = buffer[cursor + 1]
      if (comment === '--') {
        if (character === '\n') comment = ''
      } else if (comment === '/*') {
        if (character === '*' && next === '/') { cursor++; comment = '' }
      } else if (quote) {
        if (character === quote && next === quote && quote !== ']') cursor++
        else if (character === quote) quote = ''
      } else if (character === '-' && next === '-') {
        cursor++
        comment = '--'
      } else if (character === '/' && next === '*') {
        cursor++
        comment = '/*'
      } else if (character === '[' || character === '"' || character === "'" || character === '`') {
        quote = character === '[' ? ']' : character
      } else if (character === ';') {
        yield checkStatement(buffer.slice(start, cursor + 1))
        start = cursor + 1
      }
    }
    cursor -= start
    buffer = checkStatement(buffer.slice(start))
  }
  if (buffer.trim()) yield checkStatement(buffer)
}

export async function sealRecoveryFile(input, output, scratch, key, databaseId, capturedAt, sourceMode) {
  const source = await stat(input)
  if (!source.isFile() || source.size > maxD1ImportBytes) throw new Error('The D1 export exceeds the 5 GiB recovery-file limit.')
  const { cipher, metadata, prefix, tagLength } = recoveryEncryption(key, databaseId, capturedAt, { sourceMode })
  const validation = await loadRecoveryStatements(dataOnlyStatements(input), join(scratch, 'validation.sqlite'), metadata.schemaHash)
  validation.db.close()
  await writeRecoveryOutput(output, async (file) => {
    await file.writeFile(Buffer.concat([prefix, Buffer.alloc(tagLength)]))
    await pipeline(createReadStream(input), cipher, fileWriter(file, prefix.length + tagLength))
    const { bytesWritten } = await file.write(cipher.getAuthTag(), 0, tagLength, prefix.length)
    if (bytesWritten !== tagLength) throw new Error('The recovery archive authentication tag could not be saved.')
  })
  return { ...metadata, encryptedBytes: (await stat(output)).size, sqlBytes: source.size }
}

export async function openRecoveryFile(input, scratch, label, key, options) {
  const dump = join(scratch, `${label}.sql`)
  const file = await open(input, 'r')
  let metadata
  try {
    const source = await file.stat()
    if (!source.isFile() || source.size > maxD1ImportBytes + recoveryArchivePrefixBytes) {
      throw new Error('The archive exceeds the 5 GiB recovery-file limit.')
    }
    const prefix = Buffer.alloc(recoveryArchivePrefixBytes)
    const { bytesRead } = await file.read(prefix, 0, prefix.length, 0)
    const { decipher, payloadStart, authenticatedMetadata } = recoveryDecryption(
      prefix.subarray(0, bytesRead), source.size, key, maxD1ImportBytes, options)
    try {
      const cipherText = source.size === payloadStart ? Readable.from([]) : createReadStream(input, { start: payloadStart, end: source.size - 1 })
      await pipeline(cipherText, decipher,
        createWriteStream(dump, { flags: 'wx', mode: 0o600 }))
    } catch (cause) {
      throw new Error('The recovery archive failed authentication or could not be decrypted into scratch.', { cause })
    }
    metadata = authenticatedMetadata()
  } finally {
    await file.close()
  }
  try {
    const restored = await loadRecoveryStatements(dataOnlyStatements(dump), join(scratch, `${label}.sqlite`), metadata.schemaHash)
    return { ...restored, metadata }
  } finally {
    await unlink(dump)
  }
}

export async function writeRecoverySql(file, statements) {
  let bytes = 0
  const source = Readable.from((function* () {
    let chunk = ''
    for (const statement of statements) {
      const line = checkStatement(statement) + '\n'
      bytes += Buffer.byteLength(line)
      if (bytes > maxD1ImportBytes) throw new Error('The prepared SQL exceeds D1’s 5 GiB import-file limit.')
      chunk += line
      if (chunk.length >= 64 * 1024) {
        yield chunk
        chunk = ''
      }
    }
    if (chunk) yield chunk
  })())
  await pipeline(source, fileWriter(file))
}
