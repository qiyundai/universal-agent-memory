export const copyTextPath = '/vault/copy-text.js'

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
