import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const generated = join(root, '.generated')
const integration = 'integrations/chatgpt-sites'
const [packageSource, configSource] = await Promise.all([
  readFile(join(root, 'package.json'), 'utf8'),
  readFile(join(root, integration, 'wrangler.jsonc'), 'utf8'),
])
const { version, license, engines, devDependencies } = JSON.parse(packageSource)
const config = JSON.parse(configSource)

await mkdir(generated, { recursive: true })
const checkout = await mkdtemp(join(generated, 'chatgpt-site-'))
const files = [
  ['LICENSE', 'LICENSE'],
  ['src/http.ts', 'src/http.ts'],
  [`${integration}/index.ts`, `${integration}/index.ts`],
  [`${integration}/.openai/hosting.json`, '.openai/hosting.json'],
]
await Promise.all(files.map(async ([source, target]) => {
  const destination = join(checkout, target)
  await mkdir(dirname(destination), { recursive: true })
  await copyFile(join(root, source), destination)
}))

const buildArgs = ['deploy', '--dry-run', '--outdir', 'dist/server']
const manifest = {
  name: 'universal-agent-memory-chatgpt',
  version,
  license,
  private: true,
  type: 'module',
  engines,
  scripts: { build: ['wrangler', ...buildArgs].join(' ') },
  devDependencies: { wrangler: devDependencies.wrangler },
}
await Promise.all([
  writeFile(join(checkout, 'package.json'), JSON.stringify(manifest, null, 2) + '\n'),
  writeFile(join(checkout, 'wrangler.jsonc'), JSON.stringify({
    ...config, $schema: './node_modules/wrangler/config-schema.json', main: `${integration}/${config.main}`,
  }, null, 2) + '\n'),
  writeFile(join(checkout, '.gitignore'), 'node_modules/\n.wrangler/\n.env\n.env.*\n.dev.vars\n.dev.vars.*\n/dist/\n'),
])
const build = spawnSync(process.execPath, [join(root, 'node_modules/wrangler/bin/wrangler.js'), ...buildArgs], {
  cwd: checkout, stdio: 'inherit', windowsHide: true,
})
if (build.error) throw build.error
if (build.status !== 0) process.exit(build.status ?? 1)
console.log(JSON.stringify({ checkout_path: checkout }))
