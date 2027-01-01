# Exercise the exact, self-contained Windows Setup download. Optional -UpgradeFrom
# accepts a clean, trusted extracted release (0.2.0 or later). No real Steam
# discovery, previous installer executable, or game launch.
param(
    [Parameter(Mandatory)] [ValidateNotNullOrEmpty()] [string] $Setup,
    [string] $UpgradeFrom
)

$ErrorActionPreference = 'Stop'
$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
. (Join-Path $repo 'scripts\spirit-sync-install-common.ps1')

$artifacts = Join-Path $repo 'artifacts'
$fixture = Join-Path $artifacts ('setup-' + [IO.Path]::GetRandomFileName())
$special = ' ' + [char]0x97F3 + ' & test'
$download = Join-Path $fixture ('Download' + $special)
$exe = Join-Path $download 'SpiritSyncSetup.exe'
$temp = Join-Path $fixture ('Temp' + $special)
$steam = Join-Path $fixture ('Steam' + $special)
$library = Join-Path $fixture ('Library' + $special)
$game = Join-Path $library 'steamapps\common\Spirit City Fixture'
$manifest = Join-Path $library 'steamapps\appmanifest_2113850.acf'
$shipping = Join-Path $game 'SpiritCity\Binaries\Win64\SpiritCity-Win64-Shipping.exe'
$launcher = Join-Path $game 'SpiritCity.exe'
$first = Join-Path $game 'SpiritCityBackup.exe'
$latest = Join-Path $game 'SpiritCitySteamBackup.exe'
$settings = Join-Path $game 'spirit-sync.env'
$app = Join-Path $game 'SpiritSync'
$wrapper = Join-Path $app 'SpiritCity.exe'
$package = Join-Path $app 'package.json'
$record = Join-Path $app '.installed-files.json'
$selection = Join-Path $app '.spirit-sync-native-export.json'
$login = Join-Path $app '.spotify-tokens.json'
$note = Join-Path $app 'personal.txt'
$personal = Join-Path $app 'CustomAudio\Spotify\My folder\notes.txt'
$script:checks = 0

function Assert-SetupTest([bool] $Condition, [string] $Description) {
    if (-not $Condition) { throw "FAILED: $Description" }
    $script:checks++
    Write-Host "PASS $Description"
}

function Write-SetupFixture([string] $Path, [string] $Text) {
    Assert-SpiritSyncChild $fixture $Path
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Path)) | Out-Null
    [IO.File]::WriteAllText($Path, $Text)
}

function New-SetupStock([int] $Revision) {
    # Match stock version resources. Neither of these inert binaries is ever run.
    $source = Join-Path $fixture 'fixture.cs'
    Write-SetupFixture $source @"
using System.Reflection;
[assembly: AssemblyProduct("BootstrapPackagedGame")]
[assembly: AssemblyFileVersion("1.0.$Revision.0")]
public class Fixture { public static void Main() {} }
"@
    $file = Join-Path $fixture "$Revision\BootstrapPackagedGame-Win64-Shipping.exe"
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($file)) | Out-Null
    & (Join-Path $env:windir 'Microsoft.NET\Framework64\v4.0.30319\csc.exe') /nologo /target:winexe "/out:$file" $source
    if ($LASTEXITCODE -ne 0 -or -not (Test-SpiritSyncStock $file)) { throw 'Cannot compile the stock fixture.' }
    return $file
}

function Get-SetupFingerprint([string[]] $Paths) {
    $hashes = foreach ($path in $Paths) {
        Assert-SpiritSyncChild $fixture $path
        Get-SpiritSyncHash $path
    }
    return $hashes -join '/'
}

function Invoke-SetupFixture(
    [string] $Action, [string] $Target = $game, [switch] $BySteam,
    [switch] $Sidecar, [string] $Failure
) {
    # Always supply a local fixture explicitly, including in error cases. No shell
    # interprets the ampersands. WinExe requires a real process wait and UTF-8 pipes.
    Assert-SpiritSyncChild $artifacts $fixture
    Assert-SpiritSyncChild $fixture $Target
    if (-not $Target -or $Target.EndsWith('\') -or $Target.Contains('"')) { throw 'Invalid fixture target.' }
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $exe
    $rootFlag = if ($BySteam) { '--steam-root' } else { '--game-root' }
    $start.Arguments = '--' + $Action + ' ' + $rootFlag + ' "' + $Target + '"'
    if ($Sidecar) { $start.Arguments += ' --no-exe-replace' }
    Assert-SpiritSyncChild $fixture $start.FileName
    $start.WorkingDirectory = [IO.Path]::GetDirectoryName($start.FileName)
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.RedirectStandardInput = $true
    $start.StandardOutputEncoding = [Text.Encoding]::UTF8
    $start.StandardErrorEncoding = [Text.Encoding]::UTF8
    foreach ($key in @($start.EnvironmentVariables.Keys)) {
        if ($key -match '^(SPOTIFY|SPIRIT_|TOKEN_STORE_PATH|CLIENT_ID|CLIENT_SECRET|ClientID|ClientSecret|PORT|DOTNET_STARTUP_HOOKS)') {
            $start.EnvironmentVariables.Remove($key)
        }
    }
    $start.EnvironmentVariables['TEMP'] = $temp
    $start.EnvironmentVariables['TMP'] = $temp
    $start.EnvironmentVariables['DOTNET_BUNDLE_EXTRACT_BASE_DIR'] = Join-Path $temp 'bundles'
    $process = [Diagnostics.Process]::Start($start)
    try {
        $process.StandardInput.Close()
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        if (-not $process.WaitForExit(180000)) {
            $process.Kill()
            $process.WaitForExit()
            throw "Setup --$Action did not exit."
        }
        $output = $stdout.GetAwaiter().GetResult().Trim()
        $errorText = $stderr.GetAwaiter().GetResult().Trim()
        if (($output + $errorText) -match 'SETUP_TEST_PRIVATE') { throw 'Setup printed private fixture data.' }
        if ($Failure) {
            Assert-SetupTest ($process.ExitCode -ne 0 -and $errorText.Contains($Failure)) "Setup --$Action reports '$Failure' on stderr and exits with an error"
        }
        elseif ($process.ExitCode -ne 0 -or $errorText) {
            throw "Setup --$Action failed (exit $($process.ExitCode)). $errorText"
        }
        elseif ($Action -eq 'status') { return ($output | ConvertFrom-Json -ErrorAction Stop) }
        elseif ($Sidecar) {
            Assert-SetupTest ($output.Contains('"' + $wrapper + '" --spirit-sync-steam %command%')) 'Sidecar prints the exact quoted Steam launch option'
        }
    }
    finally { $process.Dispose() }
}

function Assert-SetupStatus([bool] $Installed, [bool] $Stock, [bool] $Sidecar, [string] $Version, [string] $Build) {
    $state = Invoke-SetupFixture 'status' -Target $steam -BySteam
    Assert-SetupTest ([StringComparer]::Ordinal.Equals($state.root, $game) -and
        $state.installed -is [bool] -and $state.installed -eq $Installed -and
        $state.stock -is [bool] -and $state.stock -eq $Stock -and
        $state.sidecar -is [bool] -and $state.sidecar -eq $Sidecar -and
        [string]$state.version -eq $Version -and $state.build -ceq $Build) "Steam status reports build $Build, installed=$Installed, stock=$Stock, sidecar=$Sidecar, version=$Version"
}

function Write-SetupManifest([string] $Build) {
    Write-SetupFixture $manifest ('"installdir" "Spirit City Fixture"' + [Environment]::NewLine + '"buildid" "' + $Build + '"')
}

function Write-SetupUserData {
    Write-SetupFixture $settings 'PORT=47565'
    Write-SetupFixture $login '{"fixture":"SETUP_TEST_PRIVATE_LOGIN"}'
    Write-SetupFixture $selection '{"fixture":"SETUP_TEST_PRIVATE_PINS"}'
    Write-SetupFixture $note 'Unrelated file inside the app folder'
    Write-SetupFixture $personal 'Unrelated file inside the Custom folder'
}

$inputExe = (Resolve-Path -LiteralPath $Setup).ProviderPath
Assert-SpiritSyncChild ([IO.Path]::GetPathRoot($inputExe)) $inputExe
$info = [Diagnostics.FileVersionInfo]::GetVersionInfo($inputExe)
if ($info.OriginalFilename -ne 'SpiritSyncSetup.exe') { throw 'Pass a built SpiritSyncSetup.exe with -Setup.' }
$version = "$($info.FileMajorPart).$($info.FileMinorPart).$($info.FileBuildPart)"
Assert-SpiritSyncChild $repo $artifacts
Assert-SpiritSyncChild $artifacts $fixture
if (Test-Path -LiteralPath $fixture) { throw 'Fixture path is already in use.' }
[IO.Directory]::CreateDirectory($fixture) | Out-Null
try {
    foreach ($path in $download,$temp,$game,[IO.Path]::GetDirectoryName($shipping)) {
        Assert-SpiritSyncChild $fixture $path
        [IO.Directory]::CreateDirectory($path) | Out-Null
    }
    [IO.File]::Copy($inputExe, $exe)
    Write-Host "Testing Spirit Sync Setup $version, SHA-256 $(Get-SpiritSyncHash $exe)"
    $neighbors = @('.env','.spotify-tokens.json','.spirit-sync-native-export.json','scripts\install-spirit-sync-launcher.ps1') |
        ForEach-Object { Join-Path $download $_ }
    Write-SetupFixture $neighbors[0] 'SPOTIFY_CLIENT_ID=SETUP_TEST_PRIVATE_SOURCE'
    Write-SetupFixture $neighbors[1] '{"fixture":"SETUP_TEST_PRIVATE_SOURCE"}'
    Write-SetupFixture $neighbors[2] '{"fixture":"SETUP_TEST_PRIVATE_SOURCE"}'
    Write-SetupFixture $neighbors[3] "throw 'Unexpected external script'"
    $neighborHashes = Get-SetupFingerprint $neighbors
    $a = New-SetupStock 1
    $b = New-SetupStock 2
    [IO.File]::Copy($a, $launcher)
    [IO.File]::Copy($a, $shipping)
    Write-SetupFixture (Join-Path $steam 'steamapps\libraryfolders.vdf') ('"path" "' + $library.Replace('\','\\') + '"')
    Write-SetupManifest '27153197'
    Invoke-SetupFixture 'status' -BySteam -Target (Join-Path $fixture 'Missing') -Failure 'Could not find Spirit City'
    Assert-SetupStatus $false $true $false '' '27153197'
    Assert-SetupTest ((Test-SpiritSyncSameFile $launcher $a) -and -not [IO.Directory]::Exists($app) -and
        -not [IO.File]::Exists($first) -and -not [IO.File]::Exists($settings)) 'Steam discovery leaves the game untouched'

    $userFiles = @($settings,$login,$selection,$note,$personal)
    if ($UpgradeFrom) {
        $previous = (Resolve-Path -LiteralPath $UpgradeFrom).ProviderPath
        Assert-SpiritSyncChild ([IO.Path]::GetPathRoot($previous)) $previous
        if ($fixture.StartsWith($previous.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) {
            throw 'The previous release cannot contain the test fixture.'
        }
        foreach ($name in 'package.json','bin\SpiritCity.exe','scripts\install-spirit-sync-launcher.ps1') {
            $path = Join-Path $previous $name
            Assert-SpiritSyncChild $previous $path
            if (-not [IO.File]::Exists($path)) { throw 'Pass an extracted Spirit Sync release for -UpgradeFrom.' }
        }
        $metadata = [IO.File]::ReadAllText((Join-Path $previous 'package.json')) | ConvertFrom-Json
        if ($metadata.name -ne 'spirit-sync-spotify-integration') { throw 'Unrecognized release package.' }
        $oldVersion = $metadata.version
        if ($oldVersion -isnot [string] -or $oldVersion -notmatch '^\d+\.\d+\.\d+$' -or
            [version]$oldVersion -lt [version]'0.2.0' -or [version]$oldVersion -ge [version]$version) {
            throw 'Use an older release from version 0.2.0 onward for -UpgradeFrom.'
        }
        $files = @(Get-SpiritSyncFiles $previous)
        if ($files -match '(^|\\)(\.env|spirit-sync\.env|\.spotify-tokens\.json|\.spirit-sync-native-export\.json|.*\.log)$') {
            throw 'Use a clean release without credentials or preferences for -UpgradeFrom.'
        }
        # Legacy EXEs differ in their default target and argument conventions.
        # Copy only the runtime and invoke the known script with both paths bound.
        $old = Join-Path $fixture 'previous'
        [IO.Directory]::CreateDirectory($old) | Out-Null
        foreach ($name in 'bin','dist','public','node_modules','scripts','package.json','package-lock.json','spirit-sync.env.example') {
            Copy-Item -LiteralPath (Join-Path $previous $name) -Destination $old -Recurse -Force
        }
        $scriptFile = Join-Path $old 'scripts\install-spirit-sync-launcher.ps1'
        Assert-SpiritSyncChild $fixture $scriptFile
        Assert-SpiritSyncChild $fixture $game
        $params = (Get-Command -Name $scriptFile -CommandType ExternalScript).Parameters
        if (-not $params.ContainsKey('GameRoot') -or -not $params.ContainsKey('BridgeSource')) {
            throw 'The prior release must support an explicit game root and bridge source.'
        }
        & $scriptFile -GameRoot $game -BridgeSource $old
        Assert-SetupStatus $true $false $false $oldVersion '27153197'
        Write-SetupUserData
        $before = Get-SetupFingerprint $userFiles
    }
    Invoke-SetupFixture 'install'
    Assert-SetupStatus $true $false $false $version '27153197'
    foreach ($name in $spiritSyncNodeHashes.Keys) {
        Assert-SpiritSyncNodeFile (Join-Path $app $name) $spiritSyncNodeHashes[$name]
    }
    $inventory = [IO.File]::ReadAllText($record) | ConvertFrom-Json
    Assert-SetupTest ((Test-SpiritSyncSameFile $launcher $wrapper) -and (Test-SpiritSyncSameFile $first $a) -and
        (Get-SpiritSyncHash $wrapper) -eq $inventory.launcherHash -and [IO.File]::Exists((Join-Path $app 'public\music.js')) -and
        [IO.File]::Exists((Join-Path $app 'node_modules\express\package.json')) -and
        [IO.File]::Exists((Join-Path $app 'dist\server.js')) -and [IO.File]::Exists((Join-Path $app 'SpiritCityRuntimePatch.exe'))) 'Direct install uses the embedded runtime and preserves the first Steam launcher'
    if ($UpgradeFrom) {
        Assert-SetupTest ((Get-SetupFingerprint $userFiles) -eq $before) 'Upgrade preserves sign-in, settings, pins and unrelated files byte-for-byte'
    }
    else { Write-SetupUserData }
    $preserved = $userFiles + @($first,$wrapper,$package,$record)
    $before = Get-SetupFingerprint $preserved
    Invoke-SetupFixture 'disable'
    Assert-SetupStatus $true $true $false $version '27153197'
    Assert-SetupTest ((Test-SpiritSyncSameFile $launcher $a) -and (Get-SetupFingerprint $preserved) -eq $before) 'Disable restores only the stock launcher'
    $before = Get-SetupFingerprint $userFiles
    Invoke-SetupFixture 'install' -Sidecar
    Assert-SetupStatus $true $true $true $version '27153197'
    Assert-SetupTest ((Test-SpiritSyncSameFile $launcher $a) -and (Get-SetupFingerprint $userFiles) -eq $before) 'Sidecar leaves Steam and user data in place'
    $unrelated = @($note,$personal,$shipping,$first)
    $before = Get-SetupFingerprint $unrelated
    Invoke-SetupFixture 'uninstall'
    Assert-SetupStatus $false $true $false '' '27153197'
    Assert-SetupTest ((Get-SetupFingerprint $unrelated) -eq $before -and -not [IO.File]::Exists($wrapper) -and
        -not [IO.File]::Exists($settings) -and -not [IO.File]::Exists($login) -and -not [IO.File]::Exists($selection)) 'Full removal deletes managed settings, login and pins while keeping unrelated files'

    Invoke-SetupFixture 'install'
    Assert-SetupTest ([IO.File]::Exists($settings) -and [IO.File]::ReadAllText($settings) -notmatch 'SETUP_TEST_PRIVATE' -and
        -not [IO.File]::Exists($login) -and -not [IO.File]::Exists($selection) -and (Get-SetupFingerprint $unrelated) -eq $before) 'Fresh setup ignores adjacent settings, login and pins and preserves Custom files'
    Write-SetupUserData
    $before = Get-SetupFingerprint $userFiles
    [IO.File]::Copy($b, $launcher, $true)
    Write-SetupManifest '27153198'
    Assert-SetupStatus $true $true $false $version '27153198'
    Invoke-SetupFixture 'install'
    Assert-SetupStatus $true $false $false $version '27153198'
    Assert-SetupTest ((Test-SpiritSyncSameFile $launcher $wrapper) -and (Test-SpiritSyncSameFile $latest $b) -and
        (Test-SpiritSyncSameFile $first $a) -and (Get-SetupFingerprint $userFiles) -eq $before) 'Repair after Steam update keeps both stock launchers and all user data'

    $protected = $preserved + @($launcher,$latest,$shipping)
    $original = [IO.File]::ReadAllBytes($package)
    $future = [IO.File]::ReadAllText($package) | ConvertFrom-Json
    $future.version = '65534.0.0'
    Write-SetupFixture $package ($future | ConvertTo-Json -Depth 8)
    $before = Get-SetupFingerprint $protected
    Invoke-SetupFixture 'install' -Failure 'newer version'
    Assert-SetupTest ((Get-SetupFingerprint $protected) -eq $before) 'Refused downgrade leaves all checked files unchanged'
    [IO.File]::WriteAllBytes($package, $original)
    Write-SetupFixture $launcher 'Unrelated application'
    $before = Get-SetupFingerprint $protected
    Invoke-SetupFixture 'install' -Failure 'Unrecognized SpiritCity.exe'
    Assert-SetupTest ((Get-SetupFingerprint $protected) -eq $before) 'Unknown launcher prevents replacement of any checked files'
    Invoke-SetupFixture 'uninstall' -Failure 'Unrecognized SpiritCity.exe'
    Assert-SetupTest ((Get-SetupFingerprint $protected) -eq $before) 'Unknown launcher prevents removal of any checked files'
    [IO.File]::Copy($wrapper, $launcher, $true)
    $before = Get-SetupFingerprint $unrelated
    Invoke-SetupFixture 'uninstall'
    Assert-SetupStatus $false $true $false '' '27153198'
    Assert-SetupTest ((Test-SpiritSyncSameFile $launcher $b) -and (Test-SpiritSyncSameFile $latest $b) -and
        (Get-SetupFingerprint $unrelated) -eq $before -and -not [IO.File]::Exists($wrapper)) 'Final removal restores the latest Steam build and keeps unrelated data'
    Assert-SetupTest ((Get-SetupFingerprint $neighbors) -eq $neighborHashes -and
        -not [IO.Directory]::GetDirectories($temp, 'SpiritSync-*').Length -and
        -not [IO.Directory]::GetDirectories($game, '.ss-*').Length -and
        -not [IO.File]::Exists((Join-Path $game '.spirit-sync.install.lock'))) 'Setup cleans its work areas without touching neighboring files'
    Write-Host "$script:checks single-file setup checks passed."
}
finally {
    Assert-SpiritSyncChild $repo $artifacts
    Remove-SpiritSyncWorkFolder $artifacts $fixture
}
