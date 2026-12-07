[CmdletBinding()]
param([switch]$DryRun)

$ErrorActionPreference = 'Stop'
$repoRoot = (Get-Item -LiteralPath (Split-Path -Parent $PSScriptRoot)).FullName
$allowedPaths = @('dist', 'web/dist', 'package.json', 'package-lock.json', 'deploy')
$excludedNames = @('data', '.cache', 'research', 'node_modules', '.git')
$compiledDataPath = Join-Path (Join-Path $repoRoot 'dist') 'data'

$pending = [System.Collections.Generic.Stack[System.IO.FileSystemInfo]]::new()
foreach ($path in $allowedPaths) {
    $fullPath = $repoRoot
    foreach ($segment in $path.Split('/')) {
        $fullPath = Join-Path $fullPath $segment
        if (-not (Test-Path -LiteralPath $fullPath)) {
            throw "Missing package input '$path'. Build the server and web before packaging."
        }
        $inputItem = Get-Item -LiteralPath $fullPath -Force
        if ($inputItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
            throw "Linked package input is not allowed: $fullPath"
        }
    }
    $pending.Push($inputItem)
}

$files = [System.Collections.Generic.List[System.IO.FileInfo]]::new()
while ($pending.Count -gt 0) {
    $item = $pending.Pop()
    if ($item.Name -like '.env*' -or ($item.Name -in $excludedNames -and $item.FullName -cne $compiledDataPath)) {
        continue
    }
    if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
        throw "Linked package input is not allowed: $($item.FullName)"
    }
    if ($item -is [System.IO.DirectoryInfo]) {
        foreach ($child in Get-ChildItem -LiteralPath $item.FullName -Force) {
            $pending.Push($child)
        }
    } else {
        $files.Add($item)
    }
}

$entries = @($files | Sort-Object FullName | ForEach-Object {
    [pscustomobject]@{
        Source = $_.FullName
        Name = $_.FullName.Substring($repoRoot.Length + 1).Replace('\', '/')
    }
})
if ('dist/server/index.js' -notin $entries.Name -or 'web/dist/index.html' -notin $entries.Name) {
    throw 'Missing compiled server or web entry point.'
}

if ($DryRun) {
    Write-Output "DRY RUN: $($entries.Count) files"
    $entries.Name
    return
}

Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
$outputDirectory = Join-Path $repoRoot '.cache/deploy'
New-Item -ItemType Directory -Path $outputDirectory -Force | Out-Null
$archiveName = 'qot-oracle-{0:yyyyMMdd-HHmmss-fff}.zip' -f [DateTime]::UtcNow
$archivePath = Join-Path $outputDirectory $archiveName
$checksumPath = "$archivePath.sha256"
$temporaryArchive = "$archivePath.tmp"
$temporaryChecksum = "$checksumPath.tmp"

try {
    $archive = [System.IO.Compression.ZipFile]::Open($temporaryArchive, 'Create')
    try {
        foreach ($entry in $entries) {
            [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
                $archive, $entry.Source, $entry.Name, 'Optimal'
            )
        }
    } finally {
        $archive.Dispose()
    }
    $digest = (Get-FileHash -LiteralPath $temporaryArchive -Algorithm SHA256).Hash.ToLowerInvariant()
    [System.IO.File]::WriteAllText($temporaryChecksum, "$digest  $archiveName`n", [System.Text.Encoding]::ASCII)
    Move-Item -LiteralPath $temporaryArchive -Destination $archivePath
    Move-Item -LiteralPath $temporaryChecksum -Destination $checksumPath
} finally {
    foreach ($temporaryPath in @($temporaryArchive, $temporaryChecksum)) {
        if (Test-Path -LiteralPath $temporaryPath) {
            Remove-Item -LiteralPath $temporaryPath
        }
    }
}

Write-Output $archivePath, $checksumPath
