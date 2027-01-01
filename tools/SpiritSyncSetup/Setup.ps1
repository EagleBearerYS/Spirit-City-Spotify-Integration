# Setup extracts only its embedded scripts and payload into a fresh temporary directory.
# Keep Windows PowerShell 5.1 compatible. Arguments are passed as data, never commands.
param(
    [ValidateSet('Status','Install','Disable','Uninstall')] [string] $Action,
    [string] $GameRoot, [string] $SteamRoot, [switch] $Sidecar,
    [string] $SetupVersion
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
. (Join-Path $PSScriptRoot 'spirit-sync-install-common.ps1')

function Write-SetupNotice($Message) {
    if ($Message -is [System.Management.Automation.WarningRecord]) {
        [Console]::WriteLine("SetupWarning: " + $Message.Message)
    } else { [Console]::WriteLine([string]$Message) }
}

try {
    $root = Get-SpiritSyncGameRoot $GameRoot $SteamRoot
    $package = Join-Path $root 'SpiritSync\package.json'
    $index = Join-Path $root 'SpiritSync\.installed-files.json'
    $sidecarExe = Join-Path $root 'SpiritSync\SpiritCity.exe'
    $installed = [IO.File]::Exists($index) -or [IO.File]::Exists($sidecarExe)
    $version = $null
    if ([IO.File]::Exists($package) -and (Get-Item -LiteralPath $package -Force).Length -lt 65536) {
        try {
            $data = [IO.File]::ReadAllText($package) | ConvertFrom-Json
            if ($data.name -eq 'spirit-sync-spotify-integration') {
                $installed = $true
                if ($data.version -match '^\d{1,5}\.\d{1,5}\.\d{1,5}$') { $version = [string]$data.version }
            }
        } catch { } # A damaged version label should not prevent repair.
    }
    if ($Action -eq 'Status') {
        $external = $false
        if ([IO.File]::Exists($index) -and (Get-Item -LiteralPath $index -Force).Length -lt 4194304) {
            try {
                $mode = ([IO.File]::ReadAllText($index) | ConvertFrom-Json).sidecar
                $external = $mode -is [bool] -and $mode
            } catch { }
        }
        $rootExe = Join-Path $root 'SpiritCity.exe'
        $stock = Test-SpiritSyncStock $rootExe
        $gameBuild = $null
        $apps = [IO.Directory]::GetParent($root).Parent
        if ($apps -and $apps.Name -eq 'steamapps') {
            $acf = Join-Path $apps.FullName 'appmanifest_2113850.acf'
            try {
                Assert-SpiritSyncChild $apps.FullName $acf
                if ([IO.File]::Exists($acf) -and (Get-Item -LiteralPath $acf -Force).Length -lt 1048576 -and
                    [IO.File]::ReadAllText($acf) -match '(?mi)^\s*"buildid"\s+"(\d{1,16})"') {
                    $gameBuild = $Matches[1]
                }
            } catch { }
        }
        [Console]::WriteLine((@{ root=$root; installed=$installed; version=$version; stock=$stock;
            sidecar=$external; build=$gameBuild } | ConvertTo-Json -Compress))
    }
    elseif ($Action -eq 'Install') {
        if ($version -and [version]$version -gt [version]$SetupVersion) {
            throw 'A newer version is installed. Download the latest setup from GitHub.'
        }
        & (Join-Path $PSScriptRoot 'install-spirit-sync-launcher.ps1') -GameRoot $root -NoExeReplace:$Sidecar -FromConsole 3>&1 |
            ForEach-Object { Write-SetupNotice $_ }
        if ($LASTEXITCODE) { exit $LASTEXITCODE }
    }
    else {
        & (Join-Path $PSScriptRoot 'uninstall-spirit-sync-launcher.ps1') -GameRoot $root -RemoveSpiritSyncFiles:($Action -eq 'Uninstall') -FromConsole 3>&1 |
            ForEach-Object { Write-SetupNotice $_ }
        if ($LASTEXITCODE) { exit $LASTEXITCODE }
    }
}
catch {
    Write-SpiritSyncFailure $_
    exit 1
}
