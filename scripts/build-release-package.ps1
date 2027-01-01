param(
    [ValidatePattern('^\d{1,5}\.\d{1,5}\.\d{1,5}$')]
    [string] $Version,
    [switch] $NoBundledNode,
    [switch] $WithSpotifyApp
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'spirit-sync-install-common.ps1')
. (Join-Path $PSScriptRoot 'build-spirit-sync-runtime.ps1')

$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
# Never infer a publisher registration from the developer's local .env or game.
$publisherId = $env:SPIRIT_SYNC_PUBLISHER_CLIENT_ID
if ($WithSpotifyApp -and $publisherId -cnotmatch '\A[0-9A-Fa-f]{32}\z') {
    throw '-WithSpotifyApp requires SPIRIT_SYNC_PUBLISHER_CLIENT_ID to be a 32-character hexadecimal Spotify Client ID.'
}
$current = (Get-Content -LiteralPath (Join-Path $repo 'package.json') -Raw | ConvertFrom-Json).version
if (-not $Version) { $Version = $current }
if ($Version -ne $current -or $Version -notmatch '^\d{1,5}\.\d{1,5}\.\d{1,5}$') {
    throw "Set package.json and package-lock.json to the release version first. Project version: $current"
}
Assert-SpiritSyncSystemNode
Assert-SpiritSyncTemplate $repo '.env.example'
Assert-SpiritSyncTemplate $repo 'spirit-sync.env.example'
$artifacts = Join-Path $repo 'artifacts'
if ($WithSpotifyApp) { $artifacts = Join-Path $artifacts 'with-spotify-app' }
Assert-SpiritSyncChild $repo $artifacts
[IO.Directory]::CreateDirectory($artifacts) | Out-Null
$work = Join-Path $artifacts ('.release-' + [IO.Path]::GetRandomFileName())
$stage = Join-Path $work 'package'
$suffix = if ($NoBundledNode) { '-no-node' } else { '' }
$zip = Join-Path $artifacts "SpiritSync-$Version-windows$suffix.zip"
$setup = Join-Path $artifacts 'SpiritSyncSetup.exe'
$tempZip = Join-Path $work 'release.zip'
Assert-SpiritSyncChild $artifacts $work
Assert-SpiritSyncChild $artifacts $zip
Assert-SpiritSyncChild $artifacts $setup
if (Test-Path -LiteralPath $work) { throw "Temporary path already in use: $work" }

function Publish-Artifact([string] $Source, [string] $Destination) {
    Assert-SpiritSyncChild $artifacts $Destination
    if ([IO.File]::Exists($Destination)) { [IO.File]::Replace($Source, $Destination, [NullString]::Value) }
    else { [IO.File]::Move($Source, $Destination) }
    $hash = (Get-FileHash -LiteralPath $Destination -Algorithm SHA256).Hash.ToLowerInvariant()
    Assert-SpiritSyncChild $artifacts "$Destination.sha256"
    [IO.File]::WriteAllText("$Destination.sha256", "$hash  " + [IO.Path]::GetFileName($Destination) + [Environment]::NewLine)
    Write-Host "Built $Destination ($hash)"
}

try {
    # The build tools and their subprocesses never need this variable.
    $env:SPIRIT_SYNC_PUBLISHER_CLIENT_ID = $null
    & node.exe -e "const p=require(process.argv[1]); if (p.version!==process.argv[2] || p.packages[''].version!==p.version) process.exit(1)" (Join-Path $repo 'package-lock.json') $Version
    if ($LASTEXITCODE -ne 0) { throw 'Lock file version mismatch.' }
    New-SpiritSyncRuntime $repo $work $stage
    if (-not $NoBundledNode) { Add-SpiritSyncNode $work $stage }
    $registration = Join-Path $stage 'dist\spotify-client-id.txt'
    Assert-SpiritSyncChild $stage $registration
    if (Test-Path -LiteralPath $registration) { throw 'Unexpected Spotify registration in the staged runtime.' }
    if ($WithSpotifyApp) {
        # Write only to the new stage, before indexing it for both delivery formats.
        [IO.File]::WriteAllText($registration, $publisherId, [Text.Encoding]::ASCII)
    }
    $index = @(Get-SpiritSyncPackageIndex $stage)
    [IO.File]::WriteAllLines((Join-Path $stage 'bin\runtime-files.txt'), [string[]]$index)
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    if (-not $NoBundledNode) {
        # The one-file installer contains the exact runtime, without the two ZIP wrappers.
        $payload = Join-Path $work 'payload.zip'
        [IO.Compression.ZipFile]::CreateFromDirectory($stage, $payload)
        $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $payload).Hash
        $setupDir = Join-Path $work 'setup'
        $options = @('-c','Release',"-p:Version=$Version","-p:SetupPayload=$payload","-p:PayloadSha256=$hash",
            '-p:DebugType=none','-p:DebugSymbols=false','--artifacts-path',(Join-Path $work 'dotnet'),'-o',$setupDir)
        & dotnet build (Join-Path $repo 'tools\SpiritSyncSetup\SpiritSyncSetup.csproj') @options
        if ($LASTEXITCODE -ne 0) { throw 'Building Spirit Sync Setup failed.' }
        $newSetup = Join-Path $setupDir 'SpiritSyncSetup.exe'
        if ([IO.FileInfo]::new($newSetup).Length -lt [IO.FileInfo]::new($payload).Length) { throw 'Missing installer payload.' }
    }
    foreach ($tool in 'SpiritSyncInstaller','SpiritSyncUninstaller') {
        Publish-SpiritSyncBinary $repo $work $tool (Join-Path $stage "$tool.exe")
    }
    foreach ($name in 'README.md','LICENSE','THIRD_PARTY_NOTICES.md','.env.example','SECURITY.md','PRIVACY.md',
        'CHANGELOG.md','docs\guide.md','docs\images\in-game.jpg','docs\images\library.png',
        'docs\images\pinned.jpg','docs\images\sign-in.png',
        'docs\images\devices.png','docs\images\custom.png','docs\images\setup.png','docs\images\installer.png') {
        Assert-SpiritSyncChild $repo (Join-Path $repo $name)
        $file = Join-Path $stage $name
        [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($file)) | Out-Null
        [IO.File]::Copy((Join-Path $repo $name), $file)
    }

    $contents = @(Get-SpiritSyncFiles $stage)
    foreach ($required in 'SpiritSyncInstaller.exe','SpiritSyncUninstaller.exe','bin\SpiritCity.exe','bin\SpiritCityRuntimePatch.exe',
        'bin\runtime-files.txt','dist\server.js','public\ingame.html','node_modules\express\package.json','scripts\repair-spirit-sync-launcher.ps1') {
        if ($contents -notcontains $required) { throw "Release is missing $required." }
    }
    foreach ($item in $contents) {
        if ($item -match '(^|\\)(test|tests|__tests__|\.github)\\|\.(test|spec)\.') {
            throw "Refusing to package test or development files: $item"
        }
        if ($item -match '(^|\\)(\.env|spirit-sync\.env|\.spotify-tokens\.json|\.spirit-sync-native-export\.json|.*\.log)$') {
            throw "Refusing to package a private file: $item"
        }
    }

    [IO.Compression.ZipFile]::CreateFromDirectory($stage, $tempZip)
    Publish-Artifact $tempZip $zip
    if (-not $NoBundledNode) { Publish-Artifact $newSetup $setup }
}
finally {
    $env:SPIRIT_SYNC_PUBLISHER_CLIENT_ID = $publisherId
    Remove-SpiritSyncWorkFolder $artifacts $work
}
