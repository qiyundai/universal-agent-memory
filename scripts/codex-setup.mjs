import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { z } from 'zod'

const { values } = parseArgs({
  options: {
    url: { type: 'string' },
    space: { type: 'string' },
    profile: { type: 'boolean', default: false },
    part: { type: 'string' },
  },
})

function vaultEndpoint(value) {
  const url = URL.parse(value ?? '')
  const loopback = url && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (!url || (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
      url.pathname !== '/mcp' || url.username || url.password || url.search || url.hash) {
    throw new Error('Supply the vault’s HTTPS /mcp URL or the HTTP loopback URL for a local trial.')
  }
  return url.href
}

async function main() {
  const result = z.uuid().safeParse(values.space)
  if (!result.success) throw new Error('Supply the vault space ID with --space.')
  if (values.part && !['config', 'guidance'].includes(values.part)) {
    throw new Error('Use --part config or --part guidance for a single block.')
  }
  const space = result.data.toLowerCase()
  const suffix = space.replaceAll('-', '')
  const server = values.profile ? `uam_p_${suffix}` : `uam_${suffix}`
  const tokenEnv = values.profile ? `UAM_PROFILE_TOKEN_${suffix.toUpperCase()}` : `UAM_TOKEN_${suffix.toUpperCase()}`
  const config = `[mcp_servers.${server}]
url = ${JSON.stringify(vaultEndpoint(values.url))}
bearer_token_env_var = ${JSON.stringify(tokenEnv)}
enabled = true`
  const guidanceFile = values.profile ? 'personal-profile.md' : 'project-memory.md'
  const template = await readFile(new URL(`../integrations/codex/${guidanceFile}`, import.meta.url), 'utf8')
  const guidance = template.replace('{{server}}', server).replace('{{space}}', space).trimEnd()
  if (values.part) {
    console.log(values.part === 'config' ? config : guidance)
  } else {
    console.log(`Add this table to the trusted project’s .codex/config.toml.\n\n${config}\n\nAppend this guidance to the project’s active AGENTS.md.\n\n${guidance}`)
  }
}

main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
