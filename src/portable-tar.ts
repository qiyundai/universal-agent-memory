export type ArchiveEntry = { path: string; bytes: Uint8Array } | {
  path: string; bytes: ReadableStream<Uint8Array>; size: number
}

const blockSize = 512
const encoder = new TextEncoder()

export function needsPortableTar(bytes: number, files: number) {
  return bytes >= 3.75 * 1024 ** 3 || files >= 60_000
}

function header(name: string, size: number, type: string) {
  const block = new Uint8Array(blockSize)
  const put = (offset: number, value: string) => block.set(encoder.encode(value), offset)
  put(0, name)
  put(100, '0000644')
  put(108, '0000000')
  put(116, '0000000')
  put(124, size.toString(8).padStart(11, '0'))
  put(136, '00000000000')
  put(148, '        ')
  put(156, type)
  put(257, 'ustar\0' + '00')
  const checksum = block.reduce((sum, byte) => sum + byte, 0)
  put(148, `${checksum.toString(8).padStart(6, '0')}\0 `)
  return block
}

function paxPath(path: string) {
  const entry = ` path=${path}\n`
  const bytes = encoder.encode(entry).length
  let length = bytes + 1
  while (length !== bytes + String(length).length) length = bytes + String(length).length
  return encoder.encode(`${length}${entry}`)
}

function padding(size: number) {
  return new Uint8Array((blockSize - size % blockSize) % blockSize)
}

async function* tarChunks(entries: AsyncIterable<ArchiveEntry>) {
  for await (const entry of entries) {
    const { path, bytes } = entry
    const portableName = /^[\x20-\x7e]{1,100}$/.test(path)
    if (!portableName) {
      const pax = paxPath(path)
      yield header('PaxHeaders/path', pax.length, 'x')
      yield pax
      yield padding(pax.length)
    }
    const size = 'size' in entry ? entry.size : entry.bytes.length
    yield header(portableName ? path : 'entry', size, '0')
    if (bytes instanceof Uint8Array) yield bytes
    else {
      let count = 0
      const reader = bytes.getReader()
      try {
        for (let read = await reader.read(); !read.done; read = await reader.read()) {
          count += read.value.length
          if (count > size) throw new Error('Attachment size changed during export')
          yield read.value
        }
      } finally {
        await reader.cancel().catch(() => undefined)
        reader.releaseLock()
      }
      if (count !== size) throw new Error('Attachment export ended early')
    }
    yield padding(size)
  }
  yield new Uint8Array(2 * blockSize)
}

export function streamPortableTar(entries: AsyncIterable<ArchiveEntry>) {
  const chunks = tarChunks(entries)
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = await chunks.next()
      if (chunk.done) controller.close()
      else controller.enqueue(chunk.value)
    },
    async cancel() { await chunks.return() },
  })
}
