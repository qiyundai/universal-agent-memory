import { spawn } from 'node:child_process'

export function runTrialAdapter(command, args, request, { tlsCaFile, cwd } = {}) {
  return new Promise((resolveResult, rejectResult) => {
    const env = Object.fromEntries(['PATH', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'SystemRoot', 'WINDIR',
      'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR'].filter((key) => process.env[key] !== undefined)
      .map((key) => [key, process.env[key]]))
    if (tlsCaFile !== undefined) env.NODE_EXTRA_CA_CERTS = tlsCaFile
    const child = spawn(command, args, { cwd, windowsHide: true, env: { ...env, PYTHONIOENCODING: 'utf-8' },
      stdio: ['pipe', 'pipe', 'ignore'] })
    const failure = (reason) => rejectResult(new Error(`The independent adapter ${reason} during ${request.operation}.`))
    const chunks = []
    let bytes = 0
    const timeout = setTimeout(() => stop('timed out'), 20_000)
    function stop(reason) {
      clearTimeout(timeout)
      child.kill('SIGKILL')
      child.stdin.destroy()
      child.stdout.destroy()
      failure(reason)
    }
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes > 2 * 1024 * 1024) stop('exceeded the output limit')
      else chunks.push(chunk)
    })
    child.once('error', () => stop('could not be launched'))
    child.stdin.on('error', () => stop('could not read its request'))
    child.once('close', (code) => {
      clearTimeout(timeout)
      if (code !== 0) return failure('exited unsuccessfully')
      try {
        resolveResult(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        failure('returned malformed JSON')
      }
    })
    child.stdin.end(JSON.stringify({ api_version: 1, ...request }))
  })
}
