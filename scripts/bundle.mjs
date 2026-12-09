import { readdirSync } from 'node:fs'
import { resolve } from 'node:path'

export function memoryBundle(output = '.generated/build') {
  const directory = resolve(output)
  const assets = readdirSync(directory).filter((name) => /\.(css|client\.js|woff2|cmd|ps1|txt)$/.test(name))
  return {
    modulesRoot: directory,
    modules: [
      { type: 'ESModule', path: resolve(directory, 'worker.js') },
      ...assets.map((name) => ({ type: name.endsWith('.woff2') ? 'Data' : 'Text', path: resolve(directory, name) })),
    ],
  }
}
