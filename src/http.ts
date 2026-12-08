export class RequestTooLarge extends Error {}

export async function readBody(request: Request, limit: number): Promise<string> {
  const length = request.headers.get('content-length')
  if (length !== null && Number(length) > limit) throw new RequestTooLarge()
  if (!request.body) return ''
  const reader = request.body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  let text = ''
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      bytes += chunk.value.byteLength
      if (bytes > limit) {
        await reader.cancel()
        throw new RequestTooLarge()
      }
      text += decoder.decode(chunk.value, { stream: true })
    }
    return text + decoder.decode()
  } finally {
    reader.releaseLock()
  }
}

export function json(data: unknown, status = 200, headers = new Headers()): Response {
  headers.set('Cache-Control', 'no-store')
  headers.set('X-Content-Type-Options', 'nosniff')
  return Response.json(data, { status, headers })
}
