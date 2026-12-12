import { execFile } from 'node:child_process'
import { mkdtemp, readFile, unlink, writeFile } from 'node:fs/promises'
import { request as requestHttp } from 'node:http'
import { createServer, request as requestHttps } from 'node:https'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const commandOptions = { timeout: 5_000, windowsHide: true }
const timeout = 10_000
const maxReply = 2 * 1024 * 1024
const incomingHeaders = ['authorization', 'accept', 'content-type', 'content-length', 'mcp-protocol-version', 'mcp-session-id']
const outgoingHeaders = ['content-type', 'content-length', 'cache-control', 'allow', 'www-authenticate', 'mcp-protocol-version', 'mcp-session-id']

async function nativeGitOpenSsl() {
  const paths = new Set()
  try {
    const { stdout } = await execute('where.exe', ['git.exe'], commandOptions)
    for (const path of stdout.trim().split(/\r?\n/u)) {
      if (path) paths.add(resolve(dirname(path), '..', 'mingw64', 'bin', 'openssl.exe'))
    }
  } catch {}
  for (const directory of [process.env.ProgramFiles, process.env.ProgramW6432]) {
    if (directory) paths.add(join(directory, 'Git', 'mingw64', 'bin', 'openssl.exe'))
  }
  return [...paths]
}

async function opensslExecutable() {
  const candidates = process.platform === 'win32' ? ['openssl', ...await nativeGitOpenSsl()] : ['openssl']
  for (const candidate of candidates) {
    try {
      const { stdout } = await execute(candidate, ['version'], commandOptions)
      if (stdout.startsWith('OpenSSL ')) return candidate
    } catch {}
  }
  throw new Error('The TLS fixture needs an OpenSSL executable.')
}

async function createCertificates(directory) {
  const openssl = await opensslExecutable()
  const work = await mkdtemp(join(resolve(directory), 'portable-test-tls-'))
  const caFile = join(work, 'ca.pem')
  const privateKeys = ['ca-key.pem', 'leaf-key.pem']
  const keyArgs = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes']
  const run = (...args) => execute(openssl, args, { ...commandOptions, cwd: work })
  try {
    await run('req', '-x509', ...keyArgs, '-days', '2', '-subj', '/CN=UAM disposable loopback CA',
      '-keyout', privateKeys[0], '-out', 'ca.pem', '-addext', 'basicConstraints=critical,CA:TRUE',
      '-addext', 'keyUsage=critical,keyCertSign')
    await run('req', ...keyArgs, '-subj', '/CN=127.0.0.1', '-keyout', privateKeys[1], '-out', 'leaf.csr')
    await writeFile(join(work, 'leaf-extensions.ini'), 'subjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:FALSE\n' +
      'extendedKeyUsage=serverAuth\nkeyUsage=critical,digitalSignature\n')
    await run('x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.pem', '-CAkey', privateKeys[0], '-set_serial', '1',
      '-days', '2', '-extfile', 'leaf-extensions.ini', '-out', 'leaf.pem')
    await run('verify', '-CAfile', 'ca.pem', '-verify_ip', '127.0.0.1', 'leaf.pem')
    const [ca, cert, key] = await Promise.all([readFile(caFile), readFile(join(work, 'leaf.pem')), readFile(join(work, privateKeys[1]))])
    return { caFile, ca, cert, key, openssl }
  } finally {
    await Promise.all(privateKeys.map((name) => unlink(join(work, name)).catch((error) => {
      if (error.code !== 'ENOENT') throw error
    })))
  }
}

function loopbackUrl(value, scheme) {
  const url = new URL(value)
  if (url.protocol !== scheme || url.hostname !== '127.0.0.1' || url.username || url.password || url.hash || url.search) {
    throw new TypeError('Use a numeric loopback URL for the TLS fixture.')
  }
  return url
}

function requestPath(value) {
  return typeof value === 'string' && value.startsWith('/') && !value.startsWith('//')
}

function pickHeaders(headers, names) {
  return Object.fromEntries(names.filter((name) => headers[name] !== undefined).map((name) => [name, headers[name]]))
}

function endReply(response, status, headers = {}) {
  if (response.destroyed || response.writableEnded) return
  if (response.headersSent) response.destroy()
  else response.writeHead(status, { Connection: 'close', ...headers }).end()
}

function forward(upstream, incoming, outgoing) {
  let reply
  const request = requestHttp(upstream, { method: incoming.method, path: incoming.url, agent: false,
    headers: pickHeaders(incoming.headers, incomingHeaders) }, (response) => {
    if (outgoing.destroyed || outgoing.writableEnded) {
      response.destroy()
      return
    }
    reply = response
    response.once('error', () => endReply(outgoing, 502))
    outgoing.writeHead(response.statusCode, pickHeaders(response.headers, outgoingHeaders))
    response.pipe(outgoing)
  })
  const deadline = setTimeout(() => { endReply(outgoing, 504); request.destroy() }, timeout)
  outgoing.once('close', () => {
    clearTimeout(deadline)
    request.destroy()
    reply?.destroy()
  })
  request.once('error', () => endReply(outgoing, 502))
  incoming.once('error', () => request.destroy())
  incoming.pipe(request)
}

async function openTlsProxy(credentials, upstreamOrigin, { redirect, respond } = {}) {
  const upstream = loopbackUrl(upstreamOrigin, 'http:')
  if ([redirect, respond].some((override) => override !== undefined && typeof override !== 'function')) {
    throw new TypeError('Provide functions for the TLS fixture overrides.')
  }
  const sockets = new Set()
  let requests = 0
  let tlsConnections = 0
  const server = createServer({ ...credentials, handshakeTimeout: 5_000, headersTimeout: 5_000,
    requestTimeout: timeout, connectionsCheckingInterval: 1_000 }, (incoming, outgoing) => {
    requests++
    if (!requestPath(incoming.url) || (incoming.headersDistinct.authorization?.length ?? 0) > 1) {
      endReply(outgoing, 400)
      return
    }
    try {
      const location = redirect?.(incoming)
      if (location !== undefined) {
        endReply(outgoing, 307, { Location: loopbackUrl(location, 'https:').href })
        return
      }
      const result = respond?.(incoming)
      if (result === undefined) forward(upstream, incoming, outgoing)
      else {
        const body = JSON.stringify(result)
        outgoing.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
          Connection: 'close', 'Cache-Control': 'no-store' }).end(body)
      }
    } catch {
      endReply(outgoing, 502)
    }
  })
  server.on('connection', (socket) => {
    tlsConnections++
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  await new Promise((listen, reject) => {
    server.once('error', reject).listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      listen()
    })
  })
  let closing
  return { endpoint: `https://127.0.0.1:${server.address().port}`,
    get requests() { return requests }, get tlsConnections() { return tlsConnections },
    close() {
      closing ??= new Promise((resolveClose, reject) => {
        server.close((error) => error ? reject(error) : resolveClose())
        for (const socket of sockets) socket.destroy()
      })
      return closing
    } }
}

async function replyBody(response) {
  const chunks = []
  let size = 0
  for await (const chunk of response) {
    size += chunk.length
    if (size > maxReply) throw new Error('The TLS fixture response exceeded its byte limit.')
    chunks.push(chunk)
  }
  const body = Buffer.concat(chunks, size).toString('utf8')
  return { status: response.statusCode, ok: response.statusCode >= 200 && response.statusCode < 300,
    headers: new Headers(response.headers), text: async () => body }
}

async function postWithCa(ca, origin, path, token, value) {
  const target = loopbackUrl(origin, 'https:')
  if (!requestPath(path)) throw new TypeError('Use an absolute request path for the TLS fixture.')
  const body = typeof value === 'string' ? value : JSON.stringify(value)
  return new Promise((success, fail) => {
    const request = requestHttps(target, { path, ca, rejectUnauthorized: true, agent: false, method: 'POST',
      signal: AbortSignal.timeout(timeout), headers: { Authorization: `Bearer ${token}`,
        Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body) } }, (response) => replyBody(response).then(success, fail))
    request.once('error', fail).end(body)
  })
}

export async function createPortableTestTls(directory) {
  const { caFile, ca, cert, key, openssl } = await createCertificates(directory)
  return { caFile, ca: Buffer.from(ca), openssl, openProxy: (upstream, options) => openTlsProxy({ cert, key }, upstream, options),
    post: (origin, path, token, body) => postWithCa(ca, origin, path, token, body) }
}
