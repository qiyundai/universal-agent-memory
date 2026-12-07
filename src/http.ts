export class RequestTooLarge extends Error {}

export async function readBytes(request: Request, limit: number): Promise<ArrayBuffer> {
  const length = request.headers.get('content-length')
  if (length !== null && Number(length) > limit) throw new RequestTooLarge()
  if (!request.body) return new ArrayBuffer(0)
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      bytes += chunk.value.byteLength
      if (bytes > limit) {
        await reader.cancel()
        throw new RequestTooLarge()
      }
      chunks.push(chunk.value)
    }
    const body = new Uint8Array(bytes)
    let offset = 0
    for (const chunk of chunks) {
      body.set(chunk, offset)
      offset += chunk.byteLength
    }
    return body.buffer
  } finally {
    reader.releaseLock()
  }
}

export async function readBody(request: Request, limit: number): Promise<string> {
  return new TextDecoder().decode(await readBytes(request, limit))
}

export function json(data: unknown, status = 200, headers = new Headers()): Response {
  headers.set('Cache-Control', 'no-store')
  headers.set('X-Content-Type-Options', 'nosniff')
  return Response.json(data, { status, headers })
}
