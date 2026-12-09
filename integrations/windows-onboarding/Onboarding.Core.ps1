$script:VaultOrigin = 'https://uam.quietatlas.io'
$script:McpEndpoint = "$script:VaultOrigin/mcp"

function Get-VaultOrigin([string]$Value) {
    $uri = $null
    if (-not [Uri]::TryCreate($Value, [UriKind]::Absolute, [ref]$uri) -or $uri.Scheme -ne 'https' -or
        -not $uri.Host -or $uri.AbsolutePath -ne '/' -or $uri.UserInfo -or $uri.Query -or $uri.Fragment) {
        throw 'Enter a vault origin such as https://vault.example.com, without a path or credentials.'
    }
    return $uri.GetLeftPart([UriPartial]::Authority)
}

function Get-ApplicationPath([string]$Name, [string[]]$KnownPaths = @()) {
    $command = Get-Command "$Name.exe" -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($command) { return $command.Source }
    foreach ($path in $KnownPaths) {
        if ($path -and [IO.File]::Exists($path)) { return $path }
    }
}

function Get-WindowsClients {
    $userProfile = [Environment]::GetFolderPath('UserProfile')
    $localData = [Environment]::GetFolderPath('LocalApplicationData')
    $packages = @{}
    if (Get-Command Get-AppxPackage -ErrorAction SilentlyContinue) {
        foreach ($family in @('OpenAI.Codex', 'OpenAI.ChatGPT-Desktop', '*Claude*')) {
            foreach ($package in @(Get-AppxPackage -Name $family -ErrorAction SilentlyContinue)) {
                $packages[$package.Name] = $package.InstallLocation
            }
        }
    }
    $codexPaths = @()
    if ($packages['OpenAI.Codex']) {
        $codexPaths += Join-Path $packages['OpenAI.Codex'] 'app/resources/codex.exe'
    }
    $codex = Get-ApplicationPath 'codex' $codexPaths
    $claudeCode = Get-ApplicationPath 'claude' @((Join-Path $userProfile '.local/bin/claude.exe'))
    $claudeDesktop = @(
        (Join-Path $localData 'AnthropicClaude/Claude.exe'), (Join-Path $localData 'Programs/Claude/Claude.exe')
    ) | Where-Object { [IO.File]::Exists($_) } | Select-Object -First 1
    foreach ($entry in @(
        @{ Id = 'codex'; Name = 'Codex'; Path = $codex; Detected = [bool]$codex -or $packages.ContainsKey('OpenAI.Codex'); Setup = "$script:VaultOrigin/vault?view=connect"; Chat = 'https://chatgpt.com/codex' },
        @{ Id = 'claude-code'; Name = 'Claude Code'; Path = $claudeCode; Detected = [bool]$claudeCode; Setup = 'https://claude.ai/customize/connectors'; Chat = 'https://claude.ai/new' },
        @{ Id = 'claude'; Name = 'Claude Desktop or web'; Path = $null; Detected = [bool]$claudeDesktop -or [bool]($packages.Keys -like '*Claude*'); Setup = 'https://claude.ai/customize/connectors'; Chat = 'https://claude.ai/new' },
        @{ Id = 'chatgpt'; Name = 'ChatGPT Desktop or web'; Path = $null; Detected = $packages.ContainsKey('OpenAI.ChatGPT-Desktop'); Setup = 'https://chatgpt.com/plugins'; Chat = 'https://chatgpt.com/' }
    )) {
        [pscustomobject]@{
            Id = $entry.Id; Name = $entry.Name; Path = $entry.Path; Setup = $entry.Setup; Chat = $entry.Chat
            Detected = $entry.Detected; Status = 'Ready'; Detail = ''
        }
    }
}

function Get-SeedStateDirectory([string]$Directory, [string]$Origin) {
    $algorithm = [Security.Cryptography.SHA256]::Create()
    try { $hash = $algorithm.ComputeHash([Text.Encoding]::UTF8.GetBytes($Origin)) } finally { $algorithm.Dispose() }
    return Join-Path $Directory ([BitConverter]::ToString($hash).Replace('-', '').ToLowerInvariant())
}

function Get-SeedRunId([string]$Directory, [string]$ClientId) {
    if ($ClientId -cnotmatch '^[a-z][a-z0-9-]{0,39}$') { throw 'Choose a supported assistant.' }
    [void][IO.Directory]::CreateDirectory($Directory)
    $path = Join-Path $Directory "$ClientId-run.txt"
    if (-not [IO.File]::Exists($path)) {
        $bytes = [Text.Encoding]::ASCII.GetBytes([guid]::NewGuid().ToString())
        $temporary = Join-Path $Directory "$ClientId-$([guid]::NewGuid()).tmp"
        [IO.File]::WriteAllBytes($temporary, $bytes)
        try {
            [IO.File]::Move($temporary, $path)
        } catch [IO.IOException] {
            if (-not [IO.File]::Exists($path)) { throw }
        } finally { [IO.File]::Delete($temporary) }
    }
    $id = [guid]::Empty
    if (-not [guid]::TryParseExact([IO.File]::ReadAllText($path).Trim(), 'D', [ref]$id) -or $id -eq [guid]::Empty) {
        throw 'The saved UAM onboarding run ID is invalid.'
    }
    return $id.ToString()
}

function Get-SeedPrompt([string]$Template, [string]$RunId, [string]$Source) {
    if (-not $Template.Contains('{{RUN_ID}}') -or -not $Template.Contains('{{SOURCE}}')) {
        throw 'The seed prompt file is missing its run and source placeholders.'
    }
    return $Template.Replace('{{RUN_ID}}', $RunId).Replace('{{SOURCE}}', $Source)
}

function ConvertTo-WindowsArguments([string[]]$Arguments) {
    return (($Arguments | ForEach-Object {
        if ($_ -ne '' -and $_ -notmatch '[\s"]') { $_ }
        else { '"' + ($_ -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"' }
    }) -join ' ')
}

function Start-AssistantCommand(
    [string]$Path, [string[]]$Arguments, [string]$Directory, [string]$InputText = '', [switch]$CaptureErrors
) {
    $startInfo = New-Object Diagnostics.ProcessStartInfo
    $startInfo.FileName = $Path
    $startInfo.Arguments = ConvertTo-WindowsArguments $Arguments
    $startInfo.WorkingDirectory = $Directory
    $startInfo.CreateNoWindow = $true
    $startInfo.UseShellExecute = $false
    $startInfo.RedirectStandardOutput = $true
    $startInfo.RedirectStandardError = $true
    $startInfo.RedirectStandardInput = $true
    $startInfo.StandardOutputEncoding = [Text.Encoding]::UTF8
    $startInfo.StandardErrorEncoding = [Text.Encoding]::UTF8
    $process = [Diagnostics.Process]::Start($startInfo)
    $output = $process.StandardOutput.ReadLineAsync()
    $errorDrain = if ($CaptureErrors) { $process.StandardError.ReadToEndAsync() }
        else { $process.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null) }
    try {
        if ($InputText) {
            $bytes = [Text.Encoding]::UTF8.GetBytes($InputText)
            $process.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
        }
    } catch [IO.IOException] {
    } finally {
        $process.StandardInput.Close()
    }
    return @{ Process = $process; Output = $output; ErrorDrain = $errorDrain; ReadComplete = $false }
}

function Get-RegistrationStatus([string]$ClientId, [int]$ExitCode, [string]$Output, [string]$Diagnostic = '') {
    if ($ClientId -eq 'codex') {
        if ($ExitCode -eq 1 -and "$Output`n$Diagnostic" -cmatch '(?m)^Error: No MCP server named ''uam'' found\.\s*$') { return 'Missing' }
        if ($ExitCode -ne 0) { return 'Check settings' }
        try { $entry = ConvertFrom-Json -InputObject $Output -ErrorAction Stop } catch { return 'Check settings' }
        if ($entry.name -cne 'uam') { return 'Check settings' }
        if ($entry.transport.url -cne $script:McpEndpoint) { return 'Name in use' }
        if ($entry.enabled -ne $true) { return 'Check settings' }
        return 'Configured'
    }
    if ($ExitCode -eq 0 -and $Output -match '(?im)^Added\b') { return 'Configured' }
    if ("$Output`n$Diagnostic" -match '(?im)^MCP server uam already exists\b') { return 'Name in use' }
    return 'Check settings'
}

function New-SeedProof([string]$RunId, [string]$Source) {
    return @{ RunId = $RunId; Source = $Source; Records = @{}; ReadBack = @{}; Unavailable = @{} }
}

function Add-SeedTraceLine([hashtable]$Proof, [string]$Line) {
    if ($Line -notmatch '"type"\s*:\s*"item\.completed"' -or $Line -notmatch '"type"\s*:\s*"mcp_tool_call"') { return }
    try { $event = ConvertFrom-Json -InputObject $Line -ErrorAction Stop } catch { return }
    $item = $event.item
    if ($event.type -cne 'item.completed' -or $item.type -cne 'mcp_tool_call' -or $item.server -cne 'uam' -or
        $item.status -cne 'completed' -or $item.error -or -not $item.result) { return }
    $data = $item.result.structuredContent
    if (-not $data) { $data = $item.result.structured_content }
    if (-not $data) {
        $content = @($item.result.content | Where-Object { $_.type -ceq 'text' })
        if ($content.Count -ne 1) { return }
        try { $data = ConvertFrom-Json -InputObject $content[0].text -ErrorAction Stop } catch { return }
    }
    if ($data.code) { return }
    if ($item.tool -cin @('seed_memory', 'read_seed_receipt') -and $data.run_id -ceq $Proof.RunId -and $data.batch_id -and $data.space_id) {
        if ($data.source -and $data.source -cne $Proof.Source) { return }
        foreach ($entry in $data.results) {
            if (-not $entry.entry_id) { continue }
            $entryKey = "$($data.space_id)/$($entry.entry_id)"
            if ($entry.available -ne $true -or -not $entry.record_id -or $entry.revision -lt 1) {
                $Proof.Unavailable[$entryKey] = $true
                continue
            }
            $Proof.Unavailable.Remove($entryKey)
            $record = "$($data.space_id)/$($entry.record_id)/$($entry.revision)"
            $Proof.Records[$record] = $true
        }
    } elseif ($item.tool -ceq 'read_memory' -and $data.id -and $data.space_id -and $data.revision -ge 1) {
        $record = "$($data.space_id)/$($data.id)/$($data.revision)"
        if ($Proof.Records.ContainsKey($record)) { $Proof.ReadBack[$record] = $true }
    }
}
