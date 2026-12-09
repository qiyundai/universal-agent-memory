import { json, readBody, RequestTooLarge } from '../../src/http'
import { memoryGuidance } from '../../src/memory-guidance'

interface SiteBindings {
  VAULT_MCP_URL?: string
  VAULT_TOKEN?: string
  OWNER_EMAIL?: string
}

type RpcId = string | number | null
type RpcRequest = { jsonrpc?: string; id?: RpcId; method?: string; params?: Record<string, unknown> }

const protocol = '2026-07-28'
const siteName = 'Universal Agent Memory trial'

function rpcError(id: RpcId, code: number, message: string, status = 200): Response {
  return json({ jsonrpc: '2.0', id, error: { code, message } }, status)
}

function upstreamUrl(value: string): URL {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.pathname !== '/mcp' ||
      url.search || url.hash || url.username || url.password) {
    throw new Error('Configure an HTTPS MCP endpoint.')
  }
  return url
}

async function fetch(request: Request, env: SiteBindings): Promise<Response> {
  const path = new URL(request.url).pathname
  if (path === '/' && request.method === 'GET') {
    return new Response(siteName, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
  }
  if (path !== '/mcp') return json({ code: 'not_found' }, 404)
  if (request.method !== 'POST') return json({ code: 'method_not_allowed' }, 405, new Headers({ Allow: 'POST' }))

  let message: RpcRequest
  try {
    message = JSON.parse(await readBody(request, 160_000)) as RpcRequest
  } catch (error) {
    if (error instanceof RequestTooLarge) return rpcError(null, -32600, 'Request too large.', 413)
    return rpcError(null, -32700, 'Invalid JSON.')
  }
  if (message?.jsonrpc !== '2.0' || (typeof message.id !== 'string' && typeof message.id !== 'number')) {
    return rpcError(null, -32600, 'Invalid request.')
  }
  if (message.method === 'server/discover') {
    return json({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        supportedVersions: [protocol], capabilities: { tools: {} }, serverInfo: { name: siteName, version: '0.1.0' },
        instructions: memoryGuidance,
      },
    })
  }
  if (message.method !== 'tools/list' && message.method !== 'tools/call') {
    return rpcError(message.id, -32601, 'Method unavailable.')
  }
  if (message.method === 'tools/call') {
    const email = request.headers.get('oai-authenticated-user-email')?.trim().toLowerCase()
    if (!email || email !== env.OWNER_EMAIL?.trim().toLowerCase() ||
        !request.headers.get('oai-authenticated-user-id')) {
      return rpcError(message.id, -32000, 'This trial is restricted to the Site owner.', 403)
    }
  }

  try {
    if (!env.VAULT_MCP_URL || !env.VAULT_TOKEN || !env.OWNER_EMAIL) {
      return rpcError(message.id, -32000, 'The trial connection needs setup.', 503)
    }
    const headers = new Headers({
      Authorization: `Bearer ${env.VAULT_TOKEN}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': protocol,
      'Mcp-Method': message.method,
    })
    if (message.method === 'tools/call') {
      const name = message.params?.name
      if (typeof name !== 'string' || !/^[a-zA-Z0-9_.-]{1,80}$/.test(name)) {
        return rpcError(message.id, -32602, 'A tool name is required.')
      }
      headers.set('Mcp-Name', name)
    }
    const upstream = await globalThis.fetch(upstreamUrl(env.VAULT_MCP_URL), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        ...message,
        params: {
          ...message.params,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': protocol,
            'io.modelcontextprotocol/clientInfo': { name: 'ChatGPT Sites adapter', version: '0.1.0' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
      redirect: 'manual',
    })
    if (!upstream.ok || !upstream.headers.get('Content-Type')?.includes('application/json')) {
      return rpcError(message.id, -32000, 'The vault did not return a usable response.', 502)
    }
    return json(await upstream.json())
  } catch {
    return rpcError(message.id, -32000, 'The vault connection is temporarily unavailable.', 502)
  }
}

export default { fetch } satisfies ExportedHandler<SiteBindings>
