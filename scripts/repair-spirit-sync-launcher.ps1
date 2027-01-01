param(
    [Parameter(Mandatory)] [string] $GameRoot
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'spirit-sync-install-common.ps1')
$GameRoot = Get-SpiritSyncGameRoot $GameRoot
Invoke-SpiritSyncChange $GameRoot -Repair -Action {
    param($work)
    $install = Join-Path $GameRoot 'SpiritSync'
    Assert-SpiritSyncUserPaths $GameRoot
    $record = (Get-SpiritSyncInstallation $GameRoot -RequireComplete).Record
    if ($record.launcherHash -isnot [string] -or (Get-SpiritSyncHash (Join-Path $install 'SpiritCity.exe')) -ne $record.launcherHash) {
        throw 'The installed launcher has changed. Reinstall Spirit Sync from a complete package.'
    }
    if (-not $record.node) { Assert-SpiritSyncSystemNode }
    $plan = Get-SpiritSyncLauncherPlan $GameRoot
    $plan.SourceHash = $record.launcherHash
    Set-SpiritSyncLauncher $plan $work
}
Write-Host 'Spirit Sync launcher repaired.'
