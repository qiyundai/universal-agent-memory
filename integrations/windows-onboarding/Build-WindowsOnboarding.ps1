param([string]$OutputPath = 'dist/uam-onboarding-windows.zip')

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
$destination = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputPath)
[void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($destination))
$temporary = "$destination.$([guid]::NewGuid()).tmp"
$backup = "$temporary.bak"
$timestamp = [DateTimeOffset]::Parse('2000-01-01T00:00:00+00:00')
try {
    $file = [IO.File]::Create($temporary)
    try {
        $archive = New-Object IO.Compression.ZipArchive($file, [IO.Compression.ZipArchiveMode]::Create)
        try {
            foreach ($name in @('Start-UAM.cmd', 'UAM-Onboarding.ps1', 'Onboarding.Core.ps1', 'seed-prompt.txt')) {
                $entry = $archive.CreateEntry($name, [IO.Compression.CompressionLevel]::Optimal)
                $entry.LastWriteTime = $timestamp
                $stream = $entry.Open()
                try {
                    $source = [IO.File]::OpenRead((Join-Path $PSScriptRoot $name))
                    try { $source.CopyTo($stream) } finally { $source.Dispose() }
                } finally { $stream.Dispose() }
            }
        } finally { $archive.Dispose() }
    } finally { $file.Dispose() }
    if ([IO.File]::Exists($destination)) { [IO.File]::Replace($temporary, $destination, $backup) }
    else { [IO.File]::Move($temporary, $destination) }
} finally {
    if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) }
    if ([IO.File]::Exists($backup)) { [IO.File]::Delete($backup) }
}
Write-Output $destination
