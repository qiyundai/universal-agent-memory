export const copyTextPath = '/vault/copy-text.js'

export function guidedSetupPrompt(endpoint: string, space: string, connectUrl: string) {
  return `Help me connect Universal Agent Memory (UAM) to the assistants I choose.

- MCP server URL \`${endpoint}\`
- Intended memory space ID \`${space}\`
- UAM Connect page \`${connectUrl}\`

Start by asking which assistant or device I want to set up, if it is unclear. For each assistant, check whether it already has UAM access before adding anything. Keep existing connections that point to this server. Help me choose Read only for recall or Read and write for saving and seeding memories.

Use your available browser or local tools to handle supported setup steps. Use the Windows wizard or terminal instructions on the Connect page for installed clients, and the assistant’s plugin or connector settings for ChatGPT or Claude. For a step you cannot perform, tell me what to open and what to do there, one step at a time. Pause for me to complete sign-in, enter credentials, and approve access. Keep credentials out of the chat.

Verify the connection in the assistant being set up. In that assistant, call UAM list_spaces to check the space ID and access, then use list_files with a limit of one to confirm read access. If you cannot run those checks in the target assistant, guide me through the read-only check on the Connect page in that assistant and wait for the result. If an existing ChatGPT plugin is missing the latest tools, guide me to Refresh tools in its settings.

If I want to import existing memory, confirm Read and write access to the intended space and use Copy seed command under Seed and verify. Run that command in the connected assistant if you can, or help me paste it into a fresh chat there. Use a fresh seed command for each assistant and keep the same command for a retry. Preserve existing notes. Finish with which assistants are verified and what still needs my help.`
}

export function terminalSetup(endpoint: string) {
  const missing = "Error: No MCP server named 'uam' found."
  const existing = 'Codex already has an entry named uam. Check it in MCP settings.'
  const codexHelp = 'Finish connecting Codex from its MCP settings.'
  const claudeHelp = 'Finish connecting Claude at https://claude.ai/customize/connectors'
  const bashUrl = endpoint.replaceAll("'", "'\\''")
  const powershellUrl = endpoint.replaceAll("'", "''")

  return [
    {
      id: 'powershell', label: 'Windows PowerShell',
      command: [
        `& { $uamUrl = '${powershellUrl}';`,
        'if (Get-Command codex -ErrorAction SilentlyContinue) {',
        '$uamCheck = codex mcp get uam 2>&1 | Out-String;',
        `if ($LASTEXITCODE -eq 0) { Write-Host '${existing}' }`,
        `elseif ($LASTEXITCODE -eq 1 -and ($uamCheck -split '\\r?\\n') -ccontains "${missing}") { codex mcp add uam --url $uamUrl }`,
        `else { Write-Host '${codexHelp}' } } else { Write-Host '${codexHelp}' };`,
        'if (Get-Command claude -ErrorAction SilentlyContinue) {',
        'claude mcp add --web uam $uamUrl;',
        `if ($LASTEXITCODE -ne 0) { Write-Host '${claudeHelp}' }`,
        `} else { Write-Host '${claudeHelp}' } }`,
      ].join(' '),
    },
    {
      id: 'bash', label: 'macOS and Linux Terminal',
      command: [
        `(uam_url='${bashUrl}';`,
        'if command -v codex >/dev/null 2>&1; then',
        `if uam_check=$(codex mcp get uam 2>&1); then printf '%s\\n' '${existing}';`,
        `elif [ "$?" -eq 1 ] && printf '%s\\n' "$uam_check" | grep -Fxq "${missing}"; then codex mcp add uam --url "$uam_url";`,
        `else printf '%s\\n' '${codexHelp}'; fi; else printf '%s\\n' '${codexHelp}'; fi;`,
        'if ! command -v claude >/dev/null 2>&1 || ! claude mcp add --web uam "$uam_url"; then',
        `printf '%s\\n' '${claudeHelp}'; fi)`,
      ].join(' '),
    },
  ]
}

export const copyTextScript = `
const timers = new WeakMap()

async function copyText(button, target) {
  const status = button.nextElementSibling
  status.textContent = ''
  try {
    const text = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement ? target.value : target.textContent
    await navigator.clipboard.writeText(text)
    status.textContent = 'Copied'
  } catch {
    status.textContent = 'Could not copy. Select the text to copy it.'
  }
  clearTimeout(timers.get(status))
  timers.set(status, setTimeout(() => { status.textContent = '' }, 3000))
}

if ('CommandEvent' in window) {
  document.addEventListener('command', (event) => {
    if (event.command === '--copy') void copyText(event.source, event.target)
  }, true)
} else {
  document.addEventListener('click', (event) => {
    if (event.defaultPrevented) return
    const button = event.target.closest('button[command="--copy"]')
    const target = button && document.getElementById(button.getAttribute('commandfor'))
    if (target) void copyText(button, target)
  })
}

for (const button of document.querySelectorAll('button[command="--copy"]')) button.hidden = false
`
