param(
    [ValidateNotNullOrEmpty()] [string] $GameRoot,
    [string] $BridgeSource = (Join-Path $PSScriptRoot '..'),
    [switch] $SkipNodeModules,
    [switch] $NoExeReplace,
    [ValidateNotNullOrEmpty()] [string] $SteamRoot,
    [switch] $FromConsole
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'spirit-sync-install-common.ps1')

# The EXE handles prompts and retry. Direct PowerShell callers receive the original error.
trap {
    if (-not $FromConsole) { break }
    Write-SpiritSyncFailure $_
    exit $failureCode
}

function New-SpiritSyncSettings([string] $Source, [string] $Destination, [bool] $Provisioned) {
    $envFile = Join-Path $Source '.env'
    if ([IO.File]::Exists($envFile)) {
        # Preserve accepted setting names and quoted Unicode values, but never copy unrelated
        # variables or let a development TOKEN_STORE_PATH redirect the installed token store.
        $names = 'PORT|CLIENT_ID|CLIENT_SECRET|SPOTIFY_(CLIENT_ID|CLIENT_SECRET|REDIRECT_URI|USER|USERNAME|DEVICE_NAME|PLAYBACK_MODE)|SPIRIT_SYNC_EXTERNAL_URL'
        $names += '|ClientID|ClientSecret|SpotifyUser|SpotifyDeviceName|SpotifyPlaybackMode|SpiritSyncExternalUrl'
        $settings = @(Get-Content -LiteralPath $envFile -Encoding UTF8 | Where-Object { $_ -match "^\s*($names)\s*=" })
        if ($settings.Count) {
            $settings | Set-Content -LiteralPath $Destination -Encoding UTF8
            return
        }
    }
    [IO.File]::Copy((Join-Path $Source 'spirit-sync.env.example'), $Destination)
    if (-not $Provisioned) { Write-Host 'Enter your Spotify Client ID in the Spirit Sync player or in spirit-sync.env.' }
}

function Copy-SpiritSyncPackage([string] $Source, [string] $Target, [switch] $SkipModules) {
    [IO.Directory]::CreateDirectory($Target) | Out-Null
    foreach ($dir in 'dist','public','node_modules') {
        if ($dir -eq 'node_modules' -and $SkipModules) { continue }
        $path = Join-Path $Source $dir
        $null = Get-SpiritSyncFiles $path
        Copy-Item -LiteralPath $path -Destination (Join-Path $Target $dir) -Recurse -Force
    }
    foreach ($name in 'package.json','package-lock.json') {
        [IO.File]::Copy((Join-Path $Source $name), (Join-Path $Target $name))
    }
    [IO.Directory]::CreateDirectory((Join-Path $Target 'scripts')) | Out-Null
    foreach ($name in 'spirit-sync-install-common.ps1','repair-spirit-sync-launcher.ps1') {
        [IO.File]::Copy((Join-Path $Source "scripts\$name"), (Join-Path $Target "scripts\$name"))
    }
    foreach ($name in 'SpiritCity.exe','SpiritCityRuntimePatch.exe') {
        [IO.File]::Copy((Join-Path $Source "bin\$name"), (Join-Path $Target $name))
    }
}

$failureCode = 2
$GameRoot = Get-SpiritSyncGameRoot $GameRoot $SteamRoot
$failureCode = 1
Write-Host "Spirit City folder: $GameRoot"
$BridgeSource = [IO.Path]::GetFullPath($BridgeSource).TrimEnd('\')
$install = Join-Path $GameRoot 'SpiritSync'
$settingsPath = Join-Path $GameRoot 'spirit-sync.env'
foreach ($item in 'package.json','package-lock.json','.env','spirit-sync.env.example',
    'bin\SpiritCity.exe','bin\SpiritCityRuntimePatch.exe',
    'bin\runtime-files.txt','bin\node.exe','bin\NODE-LICENSE.txt','scripts\repair-spirit-sync-launcher.ps1',
    'scripts\spirit-sync-install-common.ps1') {
    Assert-SpiritSyncChild $BridgeSource (Join-Path $BridgeSource $item)
}
Assert-SpiritSyncPackage $BridgeSource

Invoke-SpiritSyncChange $GameRoot {
    param($work, $undo)
    $ready = Join-Path $work 'new'
    $package = $BridgeSource
    if ([IO.File]::Exists((Join-Path $PSScriptRoot 'build-spirit-sync-runtime.ps1')) -and
        [IO.File]::Exists((Join-Path $BridgeSource 'tools\SpiritSyncLauncher\SpiritSyncLauncher.csproj'))) {
        # Always compile a source checkout. dist in a developer workspace can be stale.
        . (Join-Path $PSScriptRoot 'build-spirit-sync-runtime.ps1')
        $package = Join-Path $work 'package'
        New-SpiritSyncRuntime $BridgeSource $work $package -SkipNodeModules:$SkipNodeModules
    }

    Write-Host 'Preparing Spirit Sync...'
    Copy-SpiritSyncPackage $package $ready -SkipModules:$SkipNodeModules
    $index = Join-Path $package 'bin\runtime-files.txt'
    if (($FromConsole -and $package -eq $BridgeSource) -or [IO.File]::Exists($index)) {
        Assert-SpiritSyncPackageIndex $ready $index -SkipModules:$SkipNodeModules
    }
    $bundledNode = [IO.File]::Exists((Join-Path $package 'bin\node.exe')) -or
        [IO.File]::Exists((Join-Path $package 'bin\NODE-LICENSE.txt'))
    if ($bundledNode) {
        foreach ($name in $spiritSyncNodeHashes.Keys) {
            $file = Join-Path $ready $name
            [IO.File]::Copy((Join-Path $package "bin\$name"), $file)
            Assert-SpiritSyncNodeFile $file $spiritSyncNodeHashes[$name]
        }
    }
    else { Assert-SpiritSyncSystemNode }
    Assert-SpiritSyncBinary (Join-Path $ready 'SpiritCity.exe') 'SpiritCity.dll'
    Assert-SpiritSyncBinary (Join-Path $ready 'SpiritCityRuntimePatch.exe') 'SpiritCityRuntimePatch.dll'
    $required = @('dist\server.js','public\ingame.html','public\index.html')
    if (-not $SkipNodeModules) { $required += 'node_modules\express\package.json' }
    foreach ($name in $required) {
        if (-not [IO.File]::Exists((Join-Path $ready $name))) { throw "Package is missing $name." }
    }

    Assert-SpiritSyncUserPaths $GameRoot
    $prior = Get-SpiritSyncInstallation $GameRoot
    $files = @(Get-SpiritSyncInventory $ready)
    if ($SkipNodeModules) {
        $message = 'Run the installer without -SkipNodeModules to install the required dependencies.'
        if (-not $prior.Record -or $prior.Files -notcontains 'node_modules\express\package.json' -or
            -not (Test-SpiritSyncSameFile (Join-Path $install 'package-lock.json') (Join-Path $ready 'package-lock.json'))) {
            throw $message
        }
        # The inventory check already rejects extras. Do not adopt a partial
        # dependency tree as the new baseline after an interrupted update.
        $modules = @($prior.Files | Where-Object { $_.StartsWith('node_modules\') })
        $expected = @($prior.Record.files | Where-Object { $_.StartsWith('node_modules\') })
        if ($modules.Count -ne $expected.Count) { throw $message }
        $files += $modules
    }
    $plan = Get-SpiritSyncLauncherPlan $GameRoot -Restore:$NoExeReplace
    $seedSettings = -not (Test-Path -LiteralPath $settingsPath)
    $inventory = @{
        files = $files
        ownsEnv = $seedSettings -or ($prior -and $prior.OwnsEnv)
        # Last selected installation mode, independent of Steam restoring the root.
        sidecar = [bool]$NoExeReplace
        launcherHash = Get-SpiritSyncHash (Join-Path $ready 'SpiritCity.exe')
    }
    if (-not $NoExeReplace) { $plan.SourceHash = $inventory.launcherHash }
    if ($bundledNode) { $inventory.node = $spiritSyncNodeHashes }
    $inventory | ConvertTo-Json -Depth 3 | Set-Content -LiteralPath (Join-Path $ready '.installed-files.json') -Encoding UTF8
    if ($seedSettings) {
        $provisioned = [IO.File]::Exists((Join-Path $ready 'dist\spotify-client-id.txt'))
        New-SpiritSyncSettings $BridgeSource (Join-Path $work 'spirit-sync.env') $provisioned
    }

    # A failed upgrade rolls back every moved program file. Never relocate the login, preferences,
    # installed configuration, cached music folders, or other files the user keeps here.
    # A missing login or preference file may be intentional (sign-out or cleared pins).
    # Never seed either from a release folder or development checkout.
    Assert-SpiritSyncStopped $GameRoot
    foreach ($name in $spiritSyncCodeFolders + $spiritSyncCodeFiles) {
        if ($SkipNodeModules -and $name -eq 'node_modules') { continue }
        $target = Join-Path $install $name
        if ($prior -and $prior.Entries -contains $name) {
            $staged = Join-Path $work "old\$name"
            Move-SpiritSyncItem $GameRoot $target $staged $undo
            if ($prior.Snapshots.ContainsKey($name)) { Assert-SpiritSyncStagedFolder $staged $prior.Snapshots[$name] }
            elseif ([IO.Directory]::Exists($staged)) { throw "Unexpected directory in place of $target." }
        }
        if ($bundledNode -or -not $spiritSyncNodeHashes.ContainsKey($name)) {
            Move-SpiritSyncItem $GameRoot (Join-Path $ready $name) $target $undo
        }
    }
    if ($seedSettings) { Move-SpiritSyncItem $GameRoot (Join-Path $work 'spirit-sync.env') $settingsPath $undo }

    # Commit root changes last. Each replacement is atomic and the stock backup stays intact.
    Set-SpiritSyncLauncher $plan $work
}

Write-Host 'Spirit Sync installed.'
if ($NoExeReplace) {
    Write-Host 'Paste this into the Steam launch options for Spirit City:'
    Write-Host ('"' + (Join-Path $install 'SpiritCity.exe') + '" --spirit-sync-steam %command%')
}
else { Write-Host 'Remove any previous Spirit Sync Steam launch option, then launch Spirit City through Steam.' }
