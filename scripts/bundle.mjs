import { readdirSync } from 'node:fs'
import { resolve } from 'node:path'

export function memoryBundle() {
  const directory = resolve('.generated/build')
  const css = readdirSync(directory).filter((name) => name.endsWith('.css'))
  return {
    modulesRoot: directory,
    modules: [
      { type: 'ESModule', path: resolve(directory, 'worker.js') },
      ...css.map((name) => ({ type: 'Text', path: resolve(directory, name) })),
    ],
  }
}
