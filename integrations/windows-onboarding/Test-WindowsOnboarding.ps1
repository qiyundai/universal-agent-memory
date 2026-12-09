$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Onboarding.Core.ps1')

function Assert-Equal($Expected, $Actual, [string]$Case) {
    if ($Expected -cne $Actual) { throw "$Case expected [$Expected], received [$Actual]." }
}

function ConvertTo-Trace([string]$Tool, [hashtable]$Data, [string]$Server = 'uam', [string]$Status = 'completed') {
    return @{
        type = 'item.completed'; item = @{
            type = 'mcp_tool_call'; status = $Status; server = $Server; tool = $Tool
            result = @{ structured_content = $Data }
        }
    } | ConvertTo-Json -Depth 8 -Compress
}

$directory = Join-Path ([IO.Path]::GetTempPath()) ("uam-wizard-test-" + [guid]::NewGuid())
try {
    $run = Get-SeedRunId $directory 'codex'
    Assert-Equal $run (Get-SeedRunId $directory 'codex') 'Run ID is stable across retries'
    Assert-Equal $true ($run -cne (Get-SeedRunId $directory 'claude-code')) 'Each assistant gets its own run ID'
    Assert-Equal 'https://vault.example.com' (Get-VaultOrigin 'https://vault.example.com/') 'An HTTPS origin is normalized'
    foreach ($invalid in @('http://vault.example.com', 'https://vault.example.com/mcp', 'https://user@vault.example.com')) {
        $rejected = $false
        try { [void](Get-VaultOrigin $invalid) } catch { $rejected = $true }
        Assert-Equal $true $rejected 'Invalid vault origin is rejected'
    }
    Assert-Equal $true ((Get-SeedStateDirectory $directory 'https://vault.example.com') -cne (Get-SeedStateDirectory $directory $script:VaultOrigin)) 'Each vault gets its own state directory'
    $template = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'seed-prompt.txt'), [Text.Encoding]::UTF8)
    $prompt = Get-SeedPrompt $template $run 'Codex'
    Assert-Equal $true ($prompt.Contains($run) -and $prompt.Contains('Source assistant: Codex')) 'Canonical prompt has run and source'
    Assert-Equal $false ($prompt.Contains('{{RUN_ID}}') -or $prompt.Contains('{{SOURCE}}')) 'No placeholders are left'

    Assert-Equal 'Missing' (Get-RegistrationStatus 'codex' 1 '' "Error: No MCP server named 'uam' found.") 'A missing Codex entry can be configured'
    Assert-Equal 'Check settings' (Get-RegistrationStatus 'codex' 1 '' 'Other error') 'Unknown error never enables adding'
    $existing = @{ name = 'uam'; enabled = $true; transport = @{ type = 'streamable_http'; url = $script:McpEndpoint } }
    Assert-Equal 'Configured' (Get-RegistrationStatus 'codex' 0 ($existing | ConvertTo-Json -Depth 3)) 'Matching Codex config is reused'
    $existing.transport.url = 'https://another.example/mcp'
    Assert-Equal 'Name in use' (Get-RegistrationStatus 'codex' 0 ($existing | ConvertTo-Json -Depth 3)) 'Different endpoint cannot be seeded or overwritten'
    $existing.transport.url = $script:McpEndpoint
    $existing.enabled = $false
    Assert-Equal 'Check settings' (Get-RegistrationStatus 'codex' 0 ($existing | ConvertTo-Json -Depth 3)) 'Disabled Codex entry is not treated as active'
    Assert-Equal 'Configured' (Get-RegistrationStatus 'claude-code' 0 'Added HTTP MCP server uam to user config') 'Claude confirms registration'
    Assert-Equal 'Name in use' (Get-RegistrationStatus 'claude-code' 1 '' 'MCP server uam already exists in user config') 'Claude rerun retains existing entry'

    $proof = New-SeedProof $run 'Codex'
    $batch = @{ space_id = 'personal'; run_id = $run; batch_id = 'preferences'; source = 'Codex'; results = @(@{ entry_id = '1'; record_id = 'record'; revision = 2; status = 'created'; available = $true }) }
    $read = @{ id = 'record'; space_id = 'personal'; revision = 2; markdown = 'Fictional memory for the test.' }
    Add-SeedTraceLine $proof '{"type":"item.completed","item":{"type":"agent_message","text":"UAM seed succeeded"}}'
    Add-SeedTraceLine $proof (ConvertTo-Trace 'seed_memory' $batch 'another-server')
    Add-SeedTraceLine $proof (ConvertTo-Trace 'seed_memory' $batch 'uam' 'failed')
    Add-SeedTraceLine $proof (ConvertTo-Trace 'read_memory' $read)
    Assert-Equal 0 $proof.Records.Count 'Only a successful UAM seed result supplies records'
    Assert-Equal 0 $proof.ReadBack.Count 'A read without a preceding receipt is not verified'

    Add-SeedTraceLine $proof (ConvertTo-Trace 'read_seed_receipt' $batch)
    $batch.batch_id = 'reused-preferences'
    $batch.results[0].status = 'duplicate'
    Add-SeedTraceLine $proof (ConvertTo-Trace 'seed_memory' $batch)
    Assert-Equal 1 $proof.Records.Count 'Replayed receipts do not duplicate records'
    $batch.results[0].available = $false
    Add-SeedTraceLine $proof (ConvertTo-Trace 'read_seed_receipt' $batch)
    Assert-Equal 1 $proof.Unavailable.Count 'Unavailable receipts block verified status'
    $batch.results[0].available = $true
    Add-SeedTraceLine $proof (ConvertTo-Trace 'read_seed_receipt' $batch)
    Assert-Equal 0 $proof.Unavailable.Count 'A later available receipt can be verified'
    $read.revision = 1
    Add-SeedTraceLine $proof (ConvertTo-Trace 'read_memory' $read)
    Assert-Equal 0 $proof.ReadBack.Count 'Wrong revision does not verify'
    $read.revision = 2
    $read.space_id = 'work'
    Add-SeedTraceLine $proof (ConvertTo-Trace 'read_memory' $read)
    Assert-Equal 0 $proof.ReadBack.Count 'Wrong space does not verify'
    $read.space_id = 'personal'
    Add-SeedTraceLine $proof (ConvertTo-Trace 'read_memory' $read)
    Assert-Equal 1 $proof.ReadBack.Count 'Exact record read-back verifies'
    Assert-Equal $false (($proof | ConvertTo-Json -Depth 6).Contains($read.markdown)) 'Proof does not retain the note'

    $child = Join-Path $directory 'echo test.ps1'
    [IO.File]::WriteAllText($child, '[Console]::WriteLine([Console]::In.ReadToEnd())')
    $shell = Join-Path $PSHOME 'powershell.exe'
    if (-not [IO.File]::Exists($shell)) { $shell = Join-Path $PSHOME 'pwsh.exe' }
    $job = Start-AssistantCommand $shell @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $child) $directory 'Seed prompt over stdin'
    try {
        if (-not $job.Process.WaitForExit(10000)) { $job.Process.Kill(); throw 'Mock assistant timed out.' }
        Assert-Equal 0 $job.Process.ExitCode 'Mock assistant exited successfully'
        Assert-Equal 'Seed prompt over stdin' $job.Output.GetAwaiter().GetResult() 'Prompt passes via stdin, not the argument list'
    } finally { $job.Process.Dispose() }
} finally {
    [IO.File]::Delete((Join-Path $directory 'codex-run.txt'))
    [IO.File]::Delete((Join-Path $directory 'claude-code-run.txt'))
    [IO.File]::Delete((Join-Path $directory 'echo test.ps1'))
    [IO.Directory]::Delete($directory)
}
Write-Output 'Windows onboarding logic checks passed.'
