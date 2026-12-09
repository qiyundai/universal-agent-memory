param([string]$VaultOrigin = 'https://uam.quietatlas.io', [switch]$Preview, [switch]$SmokeTest)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Onboarding.Core.ps1')
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[Windows.Forms.Application]::EnableVisualStyles()

$script:VaultOrigin = Get-VaultOrigin $VaultOrigin
$script:McpEndpoint = "$script:VaultOrigin/mcp"
$script:SeedTemplate = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'seed-prompt.txt'), [Text.Encoding]::UTF8)
$script:StateDirectory = Get-SeedStateDirectory (Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'UAM/Onboarding') $script:VaultOrigin
$script:WorkingDirectory = Join-Path $script:StateDirectory 'session'
$script:Clients = if ($Preview -or $SmokeTest) {
    @('codex', 'claude-code', 'claude', 'chatgpt') | ForEach-Object {
        [pscustomobject]@{ Id = $_; Name = @{ codex = 'Codex'; 'claude-code' = 'Claude Code'; claude = 'Claude Desktop or web'; chatgpt = 'ChatGPT Desktop or web' }[$_];
            Path = $null; Detected = $_ -cin @('codex', 'claude-code'); Status = 'Ready'; Detail = '' }
    }
} else { Get-WindowsClients }

$script:Task = $null
$script:Queue = New-Object 'Collections.Generic.Queue[object]'
$script:Jobs = New-Object Windows.Forms.Timer
$script:Jobs.Interval = 100

function New-Label([string]$Text, [int]$Size = 10, [switch]$Bold) {
    $label = New-Object Windows.Forms.Label
    $label.Text = $Text
    $style = if ($Bold) { [Drawing.FontStyle]::Bold } else { [Drawing.FontStyle]::Regular }
    $label.Font = New-Object Drawing.Font('Segoe UI', $Size, $style)
    $label.Dock = 'Fill'
    $label.TextAlign = 'MiddleLeft'
    return $label
}

function New-Button([string]$Text) {
    $button = New-Object Windows.Forms.Button
    $button.Text = $Text
    $button.AutoSize = $true
    $button.Height = 34
    $button.Padding = New-Object Windows.Forms.Padding(7, 0, 7, 0)
    return $button
}

function Get-FocusedClient {
    if ($clientList.SelectedItems.Count -eq 1) { return $clientList.SelectedItems[0].Tag }
}

function UpdateView {
    foreach ($item in $clientList.Items) { $item.SubItems[2].Text = $item.Tag.Status }
    $client = Get-FocusedClient
    $busy = $null -ne $script:Task
    $connectButton.Enabled = -not $busy -and -not ($Preview -or $SmokeTest)
    $authorizeButton.Enabled = -not $busy -and -not ($Preview -or $SmokeTest) -and $null -ne $client
    $copyPromptButton.Enabled = -not $busy -and -not ($Preview -or $SmokeTest) -and $null -ne $client
    $openChatButton.Enabled = $copyPromptButton.Enabled
    $seedButton.Enabled = $copyPromptButton.Enabled -and $client.Id -eq 'codex' -and [bool]$client.Path
    if (-not $client) {
        $detail.Text = 'Select a row for setup, sign-in, and seeding options.'
        return
    }
    if ($client.Detail) { $detail.Text = $client.Detail; return }
    $detail.Text = switch ($client.Id) {
        'codex' { 'Connect UAM and approve access in your browser. You can then run the seed here or paste its prompt into a fresh Codex session.' }
        'claude-code' { 'Connect UAM, then open Claude Code and use /mcp to sign in. Copy the seed prompt and run it in a fresh session.' }
        'claude' { 'In Claude Connectors, create a custom connector named UAM. Paste the server URL, choose OAuth and automatic registration, then sign in.' }
        'chatgpt' { 'In a workspace that allows custom MCP, add the server URL under Plugins. Choose OAuth, create and install the plugin, then sign in.' }
    }
}

function Open-Browser([string]$Url) {
    Start-Process -FilePath $Url
}

function Open-AssistantTerminal($Client, [string[]]$Arguments = @()) {
    [void][IO.Directory]::CreateDirectory($script:WorkingDirectory)
    $options = @{ FilePath = $Client.Path; WorkingDirectory = $script:WorkingDirectory; WindowStyle = 'Normal' }
    if ($Arguments.Count) { $options.ArgumentList = ConvertTo-WindowsArguments $Arguments }
    Start-Process @options
}

function Open-Setup($Client) {
    Open-Browser $Client.Setup
    $Client.Status = 'Setup opened'
}

function Start-Action($Client, [string]$Stage, [string[]]$Arguments, [string]$Prompt = '') {
    [void][IO.Directory]::CreateDirectory($script:WorkingDirectory)
    $seed = $Stage -eq 'Seed'
    $job = Start-AssistantCommand $Client.Path $Arguments $script:WorkingDirectory $Prompt -CaptureErrors:(-not $seed)
    $job.Client = $Client
    $job.Stage = $Stage
    $job.Deadline = [DateTime]::UtcNow.AddMinutes(5)
    $job.Lines = New-Object 'Collections.Generic.List[string]'
    if ($seed) { $job.Proof = New-SeedProof $script:RunId $Client.Name }
    $script:Task = $job
    $Client.Status = if ($seed) { 'Seeding' } else { 'Checking setup' }
    UpdateView
}

function Start-NextSetup {
    while ($script:Queue.Count -gt 0) {
        $client = $script:Queue.Dequeue()
        if (-not $client.Path) {
            Open-Setup $client
        } elseif ($client.Id -eq 'codex') {
            Start-Action $client 'Inspect' @('mcp', 'get', 'uam', '--json')
            return
        } else {
            Start-Action $client 'ClaudeAdd' @('mcp', 'add', '--scope', 'user', '--transport', 'http', 'uam', $script:McpEndpoint)
            return
        }
    }
    UpdateView
}

function Complete-Action($Job) {
    $client = $Job.Client
    $exitCode = $Job.Process.ExitCode
    if ($Job.Stage -eq 'Seed') {
        $recordCount = $Job.Proof.Records.Count
        $readBackCount = $Job.Proof.ReadBack.Count
        $unavailableCount = $Job.Proof.Unavailable.Count
        if ($exitCode -eq 0 -and $recordCount -gt 0 -and $readBackCount -eq $recordCount -and $unavailableCount -eq 0) {
            $client.Status = 'Verified'
            $client.Detail = "UAM confirmed $readBackCount record(s) from this seed, and Codex read back each revision. Open your vault to review the notes."
        } else {
            $client.Status = 'Not verified'
            $client.Detail = "UAM read-back confirmed $readBackCount of $recordCount reported records. Unavailable entries: $unavailableCount. Copy the prompt to retry in a fresh Codex chat."
        }
        return
    }
    if ($Job.Stage -eq 'CodexAdd') {
        Start-Action $client 'InspectAfterAdd' @('mcp', 'get', 'uam', '--json')
        return
    }
    $state = Get-RegistrationStatus $client.Id $exitCode ($Job.Lines -join "`n") $Job.ErrorDrain.Result
    if ($state -eq 'Missing' -and $Job.Stage -eq 'Inspect') {
        $client.Detail = 'If the browser opens, choose your memory space and approve access.'
        Start-Action $client 'CodexAdd' @('mcp', 'add', 'uam', '--url', $script:McpEndpoint)
        return
    }
    if ($Job.Stage -eq 'InspectBeforeSeed' -and $state -eq 'Configured') {
        $prompt = Get-SeedPrompt $script:SeedTemplate $script:RunId $client.Name
        $client.Detail = 'Codex is running the seed prompt. Approvals and access rules still apply.'
        Start-Action $client 'Seed' @('exec', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', '--json', '-') $prompt
        return
    }
    if ($Job.Stage -eq 'InspectBeforeLogin' -and $state -eq 'Configured') {
        Open-AssistantTerminal $client @('mcp', 'login', 'uam', '--scopes', 'mcp:read,mcp:write')
        $client.Detail = 'Choose your memory space and approve access in the browser that Codex opens.'
        $client.Status = 'Configured'
        return
    }
    $client.Status = if ($state -eq 'Missing') { 'Set up first' } else { $state }
    $client.Detail = switch ($state) {
        'Configured' { 'The UAM entry is configured. Complete browser sign-in if needed, then seed the same space you selected in the other assistants.' }
        'Name in use' { 'An entry is already named UAM. Open its MCP settings, check the server URL and approval, then use the guided prompt.' }
        'Missing' { 'UAM is not configured for this assistant. Select it and run setup first.' }
        default { 'Open the assistant MCP settings to check its setup. You can also use the instructions on the UAM Connect page.' }
    }
}

function Clear-ActiveTask {
    $task = $script:Task
    $script:Task = $null
    if (-not $task) { return }
    if (-not $task.Process.HasExited) { $task.Process.Kill() }
    $task.Process.Dispose()
}

$script:Jobs.Add_Tick({
    $job = $script:Task
    if (-not $job) { return }
    try {
        for ($count = 0; $count -lt 100 -and -not $job.ReadComplete -and $job.Output.IsCompleted; $count++) {
            $line = $job.Output.GetAwaiter().GetResult()
            if ($null -eq $line) { $job.ReadComplete = $true; break }
            if ($job.Stage -eq 'Seed') { Add-SeedTraceLine $job.Proof $line }
            elseif ($job.Lines.Count -lt 200) { $job.Lines.Add($line) }
            $job.Output = $job.Process.StandardOutput.ReadLineAsync()
        }
        if ($job.Process.HasExited -and $job.ReadComplete -and $job.ErrorDrain.IsCompleted) {
            $script:Task = $null
            try { Complete-Action $job } finally { $job.Process.Dispose() }
            if (-not $script:Task) { Start-NextSetup }
        } elseif ([DateTime]::UtcNow -gt $job.Deadline) {
            Clear-ActiveTask
            $job.Client.Status = 'Timed out'
            $job.Client.Detail = 'Check the assistant or browser, then retry setup or paste the seed prompt into a fresh chat.'
            Start-NextSetup
        }
    } catch {
        Clear-ActiveTask
        $job.Client.Status = 'Check settings'
        $job.Client.Detail = 'The assistant command did not complete. Check setup in the assistant and retry.'
        $script:Queue.Clear()
        UpdateView
    }
})

$form = New-Object Windows.Forms.Form
$form.Text = if ($Preview -or $SmokeTest) { 'UAM Setup preview' } else { 'UAM Setup' }
$form.StartPosition = 'CenterScreen'
$form.ClientSize = New-Object Drawing.Size(776, 574)
$form.MinimumSize = New-Object Drawing.Size(760, 580)
$form.AutoScaleMode = 'Dpi'
$form.Font = New-Object Drawing.Font('Segoe UI', 10)
$form.BackColor = [Drawing.Color]::FromArgb(247, 249, 247)
$form.ForeColor = [Drawing.Color]::FromArgb(24, 47, 37)

$layout = New-Object Windows.Forms.TableLayoutPanel
$layout.Dock = 'Fill'
$layout.Padding = New-Object Windows.Forms.Padding(24, 14, 24, 14)
$layout.ColumnCount = 1
$layout.RowCount = 9
foreach ($height in @(47, 34, 30, 0, 47, 58, 33, 47, 34)) {
    $style = if ($height -eq 0) { New-Object Windows.Forms.RowStyle('Percent', 100) }
        else { New-Object Windows.Forms.RowStyle('Absolute', $height) }
    [void]$layout.RowStyles.Add($style)
}
$form.Controls.Add($layout)
$layout.Controls.Add((New-Label 'Set up Universal Agent Memory' 22 -Bold), 0, 0)
$layout.Controls.Add((New-Label 'Sign in to your vault, then connect the assistants you want to share memory.'), 0, 1)
$layout.Controls.Add((New-Label 'Choose assistants' 12 -Bold), 0, 2)

$clientList = New-Object Windows.Forms.ListView
$clientList.View = 'Details'
$clientList.FullRowSelect = $true
$clientList.MultiSelect = $false
$clientList.CheckBoxes = $true
$clientList.HideSelection = $false
$clientList.Dock = 'Fill'
$clientList.AccessibleName = 'Assistants'
[void]$clientList.Columns.Add('Assistant', 242)
[void]$clientList.Columns.Add('Availability', 184)
[void]$clientList.Columns.Add('Status', 222)
foreach ($client in $script:Clients) {
    $item = New-Object Windows.Forms.ListViewItem($client.Name)
    $item.Tag = $client
    $availability = if ($client.Detected) { 'Detected on this PC' } else { 'Guided setup available' }
    [void]$item.SubItems.Add($availability)
    [void]$item.SubItems.Add($client.Status)
    [void]$clientList.Items.Add($item)
}
$layout.Controls.Add($clientList, 0, 3)

$setupActions = New-Object Windows.Forms.FlowLayoutPanel
$setupActions.Dock = 'Fill'
$connectButton = New-Button 'Set up checked assistants'
$authorizeButton = New-Button 'Open sign-in'
$copyEndpointButton = New-Button 'Copy server URL'
$vaultButton = New-Button 'Open vault'
$setupActions.Controls.AddRange(@($connectButton, $authorizeButton, $copyEndpointButton, $vaultButton))
$layout.Controls.Add($setupActions, 0, 4)

$detail = New-Label '' 10
$detail.TextAlign = 'TopLeft'
$detail.AccessibleName = 'Selected assistant status'
$layout.Controls.Add($detail, 0, 5)
$layout.Controls.Add((New-Label 'Seed existing memories' 12 -Bold), 0, 6)
$seedActions = New-Object Windows.Forms.FlowLayoutPanel
$seedActions.Dock = 'Fill'
$seedButton = New-Button 'Run seed in Codex'
$copyPromptButton = New-Button 'Copy seed prompt'
$openChatButton = New-Button 'Open fresh chat'
$seedActions.Controls.AddRange(@($seedButton, $copyPromptButton, $openChatButton))
$layout.Controls.Add($seedActions, 0, 7)
$layout.Controls.Add((New-Label 'Choose the same space for each assistant. Approve read and write access to seed it.' 9), 0, 8)

$clientList.Add_SelectedIndexChanged({ UpdateView })
$connectButton.Add_Click({
    try {
        if ($clientList.CheckedItems.Count -eq 0) { $detail.Text = 'Check at least one assistant to continue.'; return }
        foreach ($item in $clientList.CheckedItems) { $script:Queue.Enqueue($item.Tag) }
        Start-NextSetup
    } catch { $script:Queue.Clear(); $detail.Text = 'Setup could not start. Open your vault for guided setup.' }
})
$authorizeButton.Add_Click({
    $client = Get-FocusedClient
    try {
        if ($client.Path -and $client.Status -cin @('Configured', 'Verified', 'Not verified')) {
            if ($client.Id -eq 'codex') {
                Start-Action $client 'InspectBeforeLogin' @('mcp', 'get', 'uam', '--json')
            } else {
                Open-AssistantTerminal $client
                $client.Detail = 'In Claude Code, enter /mcp, choose UAM, and complete OAuth in your browser.'
            }
        } elseif ($client.Id -eq 'claude-code' -and $client.Path) {
            Open-AssistantTerminal $client
            $client.Detail = 'In Claude Code, enter /mcp and check that UAM uses the listed URL before signing in.'
        } else { Open-Setup $client }
        UpdateView
    } catch { $detail.Text = 'Sign-in could not open. Use the assistant MCP settings.' }
})
$copyEndpointButton.Add_Click({
    try { [Windows.Forms.Clipboard]::SetText($script:McpEndpoint); $detail.Text = 'Server URL copied.' }
    catch { $detail.Text = 'The server URL could not be copied.' }
})
$vaultButton.Add_Click({
    try { Open-Browser "$script:VaultOrigin/" }
    catch { $detail.Text = "Open $script:VaultOrigin in your browser." }
})
$copyPromptButton.Add_Click({
    try {
        $client = Get-FocusedClient
        $id = Get-SeedRunId $script:StateDirectory $client.Id
        [Windows.Forms.Clipboard]::SetText((Get-SeedPrompt $script:SeedTemplate $id $client.Name))
        $client.Detail = 'Seed prompt copied. Paste it into a fresh chat with UAM connected. Review any approvals in that assistant.'
        UpdateView
    } catch { $detail.Text = 'The seed prompt could not be copied.' }
})
$openChatButton.Add_Click({
    $client = Get-FocusedClient
    try {
        if ($client.Path) { Open-AssistantTerminal $client } else { Open-Browser $client.Chat }
        if ($client.Status -ne 'Verified') { $client.Status = 'Chat opened' }
        $client.Detail = 'Paste the seed prompt into the new chat. The assistant will report any verified writes and incomplete uploads.'
        UpdateView
    } catch { $detail.Text = 'A fresh chat could not open. Start it from the assistant directly.' }
})
$seedButton.Add_Click({
    $client = Get-FocusedClient
    $confirmation = [Windows.Forms.MessageBox]::Show($form,
        'Run the seed prompt in a fresh Codex session? It may save durable notes from accessible memories to the UAM space you approved.',
        'Run memory seed', 'OKCancel', 'Question')
    if ($confirmation -ne 'OK') { return }
    try {
        $script:RunId = Get-SeedRunId $script:StateDirectory $client.Id
        Start-Action $client 'InspectBeforeSeed' @('mcp', 'get', 'uam', '--json')
    } catch { $detail.Text = 'The seed could not start. Copy the seed prompt for a fresh Codex chat.' }
})

$form.Add_FormClosing({ Clear-ActiveTask })
$form.Add_Shown({
    $clientList.Items[0].Selected = $true
    UpdateView
    if ($SmokeTest) {
        if ($clientList.Items.Count -ne 4 -or $connectButton.Enabled -or $seedButton.Enabled) { throw 'Preview safety assertion failed.' }
        $form.Close()
    }
})
if ($Preview -or $SmokeTest) { $vaultButton.Enabled = $false }
$script:Jobs.Start()
try { [void]$form.ShowDialog() } finally { $script:Jobs.Dispose(); $form.Dispose() }
if ($SmokeTest) { Write-Output 'Windows onboarding mock window check passed.' }
