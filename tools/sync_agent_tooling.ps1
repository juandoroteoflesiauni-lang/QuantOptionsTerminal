<#
.SYNOPSIS
Copy-only sync (no NTFS junctions/symlinks) of QOT agent skills & subagents
from the canonical Git repo to Codex (~/.codex) and Antigravity (~/.gemini/config/plugins/qot-advisor).
Never edits config.json or config.toml.
#>
param(
    [switch]$Check,
    [string]$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
)

$ErrorActionPreference = "Stop"

$codexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE ".codex" }
$agyPlugin = Join-Path $env:USERPROFILE ".gemini\config\plugins\qot-advisor"

$manifestJson = @'
{
  "name": "qot-advisor",
  "displayName": "QOT Quant Lead & Auditors",
  "version": "1.0.0",
  "description": "Read-only quantitative research lead skill and PIT/math auditor subagents for QuantOptionsTerminal worktrees.",
  "suggestedPrompts": [
    "Audit the latest Codex piece in read-only mode using qot-pit-auditor and qot-math-auditor",
    "Draft a surgical Codex prompt for the next approved v2 piece under the 12 gates",
    "Check the PIT contract, holdout cutoff, and known DuckDB schema traps"
  ]
}
'@

$fileMap = @(
    # Codex executor skill + bundled PIT cheatsheet (for worktrees created prior to merge)
    @{ Src = ".agents\skills\qot-codex-executor\SKILL.md";                     Dst = (Join-Path $codexHome "skills\qot-codex-executor\SKILL.md") },
    @{ Src = ".agents\skills\qot-codex-executor\agents\openai.yaml";           Dst = (Join-Path $codexHome "skills\qot-codex-executor\agents\openai.yaml") },
    @{ Src = ".agents\skills\qot-codex-executor\scripts\verify_v2_piece.py";   Dst = (Join-Path $codexHome "skills\qot-codex-executor\scripts\verify_v2_piece.py") },
    @{ Src = "docs\pit_contract_cheatsheet.md";                                Dst = (Join-Path $codexHome "skills\qot-codex-executor\references\pit_contract_cheatsheet.md") },

    # Codex custom subagents (prefixed qot_ to avoid cross-repo collisions)
    @{ Src = ".codex\agents\qot_code_scout.toml";                              Dst = (Join-Path $codexHome "agents\qot_code_scout.toml") },
    @{ Src = ".codex\agents\qot_pit_auditor.toml";                             Dst = (Join-Path $codexHome "agents\qot_pit_auditor.toml") },
    @{ Src = ".codex\agents\qot_math_verifier.toml";                           Dst = (Join-Path $codexHome "agents\qot_math_verifier.toml") },

    # Antigravity read-only advisor plugin (toggleable via customization://qot-advisor)
    @{ Src = ".agents\skills\qot-quant-lead\SKILL.md";                                Dst = (Join-Path $agyPlugin "skills\qot-quant-lead\SKILL.md") },
    @{ Src = ".agents\skills\qot-quant-lead\references\v2_roadmap_and_evidence.md";   Dst = (Join-Path $agyPlugin "skills\qot-quant-lead\references\v2_roadmap_and_evidence.md") },
    @{ Src = "docs\pit_contract_cheatsheet.md";                                       Dst = (Join-Path $agyPlugin "skills\qot-quant-lead\references\pit_contract_cheatsheet.md") },
    @{ Src = ".agents\agents\qot-pit-auditor.md";                                     Dst = (Join-Path $agyPlugin "agents\qot-pit-auditor.md") },
    @{ Src = ".agents\agents\qot-math-auditor.md";                                    Dst = (Join-Path $agyPlugin "agents\qot-math-auditor.md") }
)

function Get-BytesSha256([byte[]]$Bytes) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        return ([System.BitConverter]::ToString($sha.ComputeHash($Bytes)) -replace "-", "").ToLowerInvariant()
    } finally {
        $sha.Dispose()
    }
}

$drift = 0
$copied = 0
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

foreach ($entry in $fileMap) {
    $srcPath = Join-Path $RepoRoot $entry.Src
    if (-not (Test-Path -LiteralPath $srcPath)) {
        throw "Missing canonical source file: $srcPath"
    }
    $srcBytes = [System.IO.File]::ReadAllBytes($srcPath)
    $dstPath = $entry.Dst
    $matches = $false
    if (Test-Path -LiteralPath $dstPath) {
        $dstBytes = [System.IO.File]::ReadAllBytes($dstPath)
        $matches = (Get-BytesSha256 $srcBytes) -eq (Get-BytesSha256 $dstBytes)
    }
    if (-not $matches) {
        if ($Check) {
            Write-Output "DRIFT: $dstPath"
            $drift++
        } else {
            $parent = Split-Path -Parent $dstPath
            if (-not (Test-Path -LiteralPath $parent)) {
                New-Item -ItemType Directory -Path $parent -Force | Out-Null
            }
            [System.IO.File]::WriteAllBytes($dstPath, $srcBytes)
            Write-Output "SYNCED: $dstPath"
            $copied++
        }
    }
}

# Sync plugin.json
$pluginJsonPath = Join-Path $agyPlugin "plugin.json"
$pluginJsonBytes = $utf8NoBom.GetBytes(($manifestJson -replace "`r`n", "`n") + "`n")
$jsonMatches = $false
if (Test-Path -LiteralPath $pluginJsonPath) {
    $jsonMatches = (Get-BytesSha256 $pluginJsonBytes) -eq (Get-BytesSha256 ([System.IO.File]::ReadAllBytes($pluginJsonPath)))
}
if (-not $jsonMatches) {
    if ($Check) {
        Write-Output "DRIFT: $pluginJsonPath"
        $drift++
    } else {
        $parent = Split-Path -Parent $pluginJsonPath
        if (-not (Test-Path -LiteralPath $parent)) {
            New-Item -ItemType Directory -Path $parent -Force | Out-Null
        }
        [System.IO.File]::WriteAllBytes($pluginJsonPath, $pluginJsonBytes)
        Write-Output "SYNCED: $pluginJsonPath"
        $copied++
    }
}

if ($Check) {
    if ($drift -gt 0) {
        Write-Output "FAIL: $drift file(s) out of sync. Run tools/sync_agent_tooling.ps1."
        exit 1
    }
    Write-Output "PASS: all $($fileMap.Count + 1) synced files match canonical repo copies."
    exit 0
}

Write-Output "DONE: synced $copied updated file(s) ($($fileMap.Count + 1) total managed)."
