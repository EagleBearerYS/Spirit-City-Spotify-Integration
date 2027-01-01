# Run in Windows PowerShell or PowerShell 7 on Windows.
# With -ReleaseRoot, exercise both EXE wrappers from a clean, extracted package.
# Add -UpgradeFrom pointing to an older clean release to exercise a real package upgrade.
# Add -LargeLibrary on an NTFS volume to generate and remove 5,000 sparse tracks.
# Every install target is a disposable fixture. Never use the PC's Steam registry or library.
param([string] $ReleaseRoot, [string] $UpgradeFrom, [switch] $LargeLibrary)

$ErrorActionPreference = 'Stop'
if ($LargeLibrary -and -not $ReleaseRoot) { throw 'Use -LargeLibrary together with -ReleaseRoot.' }
$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$scripts = Join-Path $repo 'scripts'
. (Join-Path $scripts 'spirit-sync-install-common.ps1')

$artifacts = Join-Path $repo 'artifacts'
# Leave space for game filenames even in a nested checkout. The writer's
# explicit path limit and recovery are tested separately by library-stress.
$fixture = Join-Path $artifacts ('i-' + [IO.Path]::GetRandomFileName())
$steam = Join-Path $fixture 'Steam'
$library = Join-Path $fixture 'B'
$game = Join-Path $library 'steamapps\common\Spirit City Lofi Sessions'
$rootExe = Join-Path $game 'SpiritCity.exe'
$first = Join-Path $game 'SpiritCityBackup.exe'
$latest = Join-Path $game 'SpiritCitySteamBackup.exe'
$install = Join-Path $game 'SpiritSync'
$wrapper = Join-Path $install 'SpiritCity.exe'
$envPath = Join-Path $game 'spirit-sync.env'
$repair = Join-Path $install 'scripts\repair-spirit-sync-launcher.ps1'
$login = Join-Path $install '.spotify-tokens.json'
$choice = Join-Path $install '.spirit-sync-native-export.json'
$cache = Join-Path $install 'CustomAudio\Spotify\Example'
$installedPage = Join-Path $install 'public\ingame.html'
$script:checks = 0

function Assert-InstallTest([bool] $Condition, [string] $Description) {
    if (-not $Condition) { throw "FAILED: $Description" }
    $script:checks++
    Write-Host "PASS $Description"
}

function Write-InstallFixture([string] $Path, [string] $Content) {
    Assert-SpiritSyncChild $fixture $Path
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Path)) | Out-Null
    [IO.File]::WriteAllText($Path, $Content)
}

function Write-ProxyFixture([string] $Folder, [switch] $Recording, [switch] $Legacy) {
    $wav = Join-Path $Folder 'song.wav'
    Assert-SpiritSyncChild $fixture $wav
    [IO.Directory]::CreateDirectory($Folder) | Out-Null
    $writer = [IO.BinaryWriter]::new([IO.File]::Create($wav))
    try {
        $writer.Write([Text.Encoding]::ASCII.GetBytes('RIFF'))
        $writer.Write([int]38)
        $writer.Write([Text.Encoding]::ASCII.GetBytes('WAVEfmt '))
        $writer.Write([int]16)
        $writer.Write([int16]1)
        $writer.Write([int16]1)
        $writer.Write([int]8000)
        $writer.Write([int]16000)
        $writer.Write([int16]2)
        $writer.Write([int16]16)
        $writer.Write([Text.Encoding]::ASCII.GetBytes('data'))
        $writer.Write([int]2)
        $writer.Write([int16][bool]$Recording)
    }
    finally { $writer.Dispose() }
    $playlist = @{
        folder = [IO.Path]::GetFileName($Folder)
        name = 'Example'
        source = 'spotify:liked'
        tracks = @(@{ file = 'song.wav'; uri = 'spotify:track:abc'; bytes = 46 })
    }
    if ($Legacy) {
        $playlist.version = 1
        Write-InstallFixture (Join-Path $Folder 'manifest.json') ($playlist | ConvertTo-Json -Depth 5)
    }
    else {
        $cover = Join-Path $Folder 'cover.png'
        Write-InstallFixture $cover 'test cover fixture'
        $playlist.cover = @{ file = 'cover.png'; sha256 = (Get-SpiritSyncHash $cover).ToLowerInvariant() }
        $manifest = @{ version = 2; playlists = @($playlist) }
        Write-InstallFixture (Join-Path (Split-Path -LiteralPath $Folder) 'manifest.json') ($manifest | ConvertTo-Json -Depth 5)
    }
}

function Test-InstalledBridge([string] $Node) {
    # Use the actual installed app on an ephemeral loopback port. Never read a real login,
    # call Spotify or start the native library writer from an installer test.
    $probe = Join-Path $install 'probe.mjs'
    Write-InstallFixture $probe @'
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { sep } from 'node:path';
for (const name of Object.keys(process.env)) {
    if (/^(SPOTIFY|SPIRIT_|TOKEN_STORE_PATH|CLIENT_ID|CLIENT_SECRET|ClientID|ClientSecret|PORT)/i.test(name))
        delete process.env[name];
}
const require = createRequire(import.meta.url);
for (const name of ['express', 'cookie-parser', 'dotenv']) {
    if (!require.resolve(name).startsWith(process.cwd() + sep)) throw new Error('Missing local package ' + name);
}
const { createBridge } = await import('./dist/app.js');
const { loadConfig } = await import('./dist/config.js');
const config = loadConfig();
if (config.loadedEnvFiles.length) throw new Error('Unexpected configuration in test package');
const server = createBridge(config, undefined, null).listen(0, '127.0.0.1');
await once(server, 'listening');
config.port = server.address().port;
try {
    for (const route of ['/api/health', '/spirit-sync', '/player', '/native-export', '/music.js', '/music.css']) {
        const response = await fetch('http://127.0.0.1:' + config.port + route, { redirect: 'manual' });
        if (response.status !== 200 || !(await response.text())) throw new Error('Unable to serve ' + route);
    }
} finally {
    server.close();
    server.closeAllConnections();
}
'@
    Push-Location -LiteralPath $install
    try {
        & $Node $probe
        Assert-InstallTest ($LASTEXITCODE -eq 0) 'Installed bridge loads local dependencies and serves its pages over loopback'
    }
    finally { Pop-Location; [IO.File]::Delete($probe) }
}

function Test-AudioProtection([string] $Case) {
    $root = Join-Path $fixture ("Audio " + $Case)
    $app = Join-Path $root 'SpiritSync'
    $folder = Join-Path $app 'CustomAudio\Spotify\Example'
    $foreign = Join-Path $app 'Pictures\Family.jpg'
    $art = Join-Path $folder 'cover.png'
    $link = Join-Path $folder 'linked'
    $manifest = Join-Path $app 'CustomAudio\Spotify\manifest.json'
    $journal = Join-Path $app 'CustomAudio\.spotify-edit\before\manifest.json'
    $unlisted = $null
    Write-InstallFixture (Join-Path $root 'SpiritCity\Binaries\Win64\SpiritCity-Win64-Shipping.exe') 'fixture'
    [IO.File]::Copy($a, (Join-Path $root 'SpiritCity.exe'))
    Write-InstallFixture $foreign 'not part of the installer'
    Write-ProxyFixture $folder -Recording:($Case -eq 'recording')
    $keep = $Case -notin 'verified','ordered','arriving-code'
    try {
        switch ($Case) {
            { $_ -in 'ordered','unlisted-key' } {
                # Windows PowerShell's default hashtable considers these two distinct
                # 16-character prefixes equal. The visible labels are identical.
                $zero = [string][char]0x200B
                $one = [string][char]0x200C
                $firstName = $zero * 15 + $one + 'track.wav'
                $nextName = $zero * 14 + $one + $zero + 'track.wav'
                $sample = Join-Path $folder 'song.wav'
                $content = Get-Content -LiteralPath $manifest -Raw -Encoding UTF8 | ConvertFrom-Json
                $bytes = [byte[]]([IO.File]::ReadAllBytes($sample) + 0 + 0)
                $bytes[4] = 40
                $bytes[40] = 4
                [IO.File]::WriteAllBytes((Join-Path $folder $firstName), $bytes)
                if ($Case -eq 'ordered') {
                    $content.playlists[0].tracks += @{ file = $firstName; uri = 'spotify:track:def'; bytes = 48 }
                    $bytes = [byte[]]($bytes + 0 + 0)
                    $bytes[4] = 42
                    $bytes[40] = 6
                    [IO.File]::WriteAllBytes((Join-Path $folder $nextName), $bytes)
                }
                else {
                    # Only the hidden prefix differs from the expected, silent WAV.
                    $unlisted = Join-Path $folder $firstName
                }
                $content.playlists[0].tracks += @{ file = $nextName; uri = 'spotify:track:ghi'; bytes = $bytes.Length }
                Write-InstallFixture $manifest ($content | ConvertTo-Json -Depth 5)
            }
            'journal' { Write-InstallFixture $journal 'incomplete edit' }
            'art-edited' { Write-InstallFixture $art 'Test cover fixture' }
            'art-oversize' {
                $handle = [IO.File]::OpenWrite($art)
                try { $handle.SetLength(1MB + 1) } finally { $handle.Dispose() }
                $content = Get-Content -LiteralPath $manifest -Raw -Encoding UTF8 | ConvertFrom-Json
                $content.playlists[0].cover.sha256 = (Get-SpiritSyncHash $art).ToLowerInvariant()
                Write-InstallFixture $manifest ($content | ConvertTo-Json -Depth 5)
            }
            'extra-photo' { Write-InstallFixture (Join-Path $folder 'photo.jpg') 'unrelated image' }
            'empty-folder' { [IO.Directory]::CreateDirectory((Join-Path $folder 'My recordings')) | Out-Null }
            'link' { New-Item -ItemType Junction -Path $link -Target (Split-Path -LiteralPath $foreign) | Out-Null }
        }
        $beforeArt = Get-SpiritSyncHash $art
        $beforeAudio = Get-SpiritSyncHash (Join-Path $folder 'song.wav')
        & (Join-Path $scripts 'install-spirit-sync-launcher.ps1') -GameRoot $root -BridgeSource $package -NoExeReplace
        if ($Case -in 'arriving-photo','arriving-code') {
            # Inject a new file after validation with no timing or background job dependency.
            $photo = if ($Case -eq 'arriving-code') { Join-Path $app 'public\new-photo.jpg' }
                     else { Join-Path $folder 'new-photo.jpg' }
            $aborted = $false
            try {
                & (Join-Path $scripts 'uninstall-spirit-sync-launcher.ps1') -GameRoot $root -RemoveSpiritSyncFiles 6>&1 |
                    ForEach-Object {
                        if ([string]$_ -like 'Verification complete.*') { Write-InstallFixture $photo 'arriving photo' }
                    }
            }
            catch { $aborted = $_.Exception.Message -match '(Custom audio|Spirit Sync files) changed' }
            Assert-InstallTest ($aborted -and [IO.File]::ReadAllText($photo) -eq 'arriving photo' -and
                [IO.File]::Exists((Join-Path $app 'SpiritCity.exe'))) "A new file arriving during uninstall rolls back the removal ($Case)"
            if ($Case -eq 'arriving-code') { [IO.File]::Delete($photo) }
        }
        & (Join-Path $scripts 'uninstall-spirit-sync-launcher.ps1') -GameRoot $root -RemoveSpiritSyncFiles
        $intact = -not $keep -or ((Get-SpiritSyncHash $art) -eq $beforeArt -and
            (Get-SpiritSyncHash (Join-Path $folder 'song.wav')) -eq $beforeAudio)
        Assert-InstallTest ($intact -and [IO.Directory]::Exists($folder) -eq $keep -and
            ($Case -ne 'journal' -or [IO.File]::ReadAllText($journal) -eq 'incomplete edit') -and
            ($Case -ne 'arriving-photo' -or [IO.File]::ReadAllText($photo) -eq 'arriving photo') -and
            (-not $unlisted -or [IO.File]::Exists($unlisted)) -and
            [IO.File]::ReadAllText($foreign) -eq 'not part of the installer' -and
            -not [IO.File]::Exists((Join-Path $app 'SpiritCity.exe'))) "Custom audio ownership check for $Case"
    }
    finally {
        if ($Case -eq 'link' -and [IO.Directory]::Exists($link)) { [IO.Directory]::Delete($link) }
    }
}

function Test-LargeLibraryRemoval {
    $writer = Join-Path $install 'SpiritCityRuntimePatch.exe'
    $root = Join-Path $install 'CustomAudio\Spotify'
    Assert-SpiritSyncChild $fixture $writer
    Assert-SpiritSyncChild $fixture $root
    if ([IO.Directory]::Exists($root) -or
        -not (Test-SpiritSyncSameFile $writer (Join-Path $package 'bin\SpiritCityRuntimePatch.exe'))) {
        throw 'Expected a clean fixture with the packaged writer.'
    }
    # Prove that sparse files work here before generating 14 GB of logical data.
    # The offline writer reads only these synthetic titles and never receives a game path.
    foreach ($count in 2,5000) {
        $tracks = @(1..$count | ForEach-Object {
            @{ title = 'Same'; artist = 'Row'; uri = "spotify:track:Test$_"; durationMs = 180000 }
        })
        $list = @{ source = 'spotify:liked'; name = 'Order'; tracks = $tracks }
        $payload = ConvertTo-Json -Compress -Depth 5 -InputObject @($list)
        $report = $payload | & $writer sync-library
        if ($LASTEXITCODE) { throw 'Could not prepare the offline library.' }
        $result = $report | ConvertFrom-Json
        $folders = [int][Math]::Ceiling($count / 100.0)
        if ($result.playlists -ne 1 -or $result.folders -ne $folders -or $result.tracks -ne $count) {
            throw 'Unexpected source, folder or track count in the writer response.'
        }
        $keys = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
        $labels = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
        Assert-SpiritSyncChild $fixture $root
        $pages = @([IO.DirectoryInfo]::new($root).EnumerateDirectories())
        if ($pages.Count -ne $folders) { throw 'Unexpected number of physical playlist folders.' }
        foreach ($page in $pages) {
            Assert-SpiritSyncChild $fixture $page.FullName
            $files = @($page.EnumerateFiles('*.wav'))
            if ($files.Count -ne [Math]::Min(100, $count)) { throw 'Unexpected page size.' }
            foreach ($file in $files) {
                if ($file.Attributes -band [IO.FileAttributes]::ReparsePoint -or
                    -not ($file.Attributes -band [IO.FileAttributes]::SparseFile)) {
                    throw 'The large-library test requires sparse files on this volume.'
                }
                if ($file.Name -notmatch '^[\u200b\u200c]{16}' -or -not $keys.Add($file.Name.Substring(0, 16))) {
                    throw 'Expected a unique hidden order key on each track.'
                }
                $null = $labels.Add($file.Name.Substring(16))
            }
        }
        if ($keys.Count -ne $count -or $labels.Count -ne 1) { throw 'Unexpected track count or visible names.' }
    }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    & (Join-Path $package 'SpiritSyncUninstaller.exe') --game-root $game --non-interactive
    Assert-InstallTest ($LASTEXITCODE -eq 0 -and -not [IO.Directory]::Exists($root)) 'Uninstaller removes 5,000 same-title tracks across 50 folders'
    Write-Host "Large library removal took $([Math]::Round($timer.Elapsed.TotalSeconds, 2)) seconds."
}

function New-InstallBinary([string] $Path, [string] $Product, [int] $Build) {
    # Use tiny non-game programs with the same version-resource layout as the
    # originals. No installed application, real config or user credentials are ever copied.
    $source = Join-Path $fixture 'fixture.cs'
    Write-InstallFixture $source @"
using System.Reflection;
[assembly: AssemblyProduct("$Product")]
[assembly: AssemblyFileVersion("1.0.$Build.0")]
public class Fixture {
    public static void Main() { System.Threading.Thread.Sleep(30000); }
}
"@
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Path)) | Out-Null
    & (Join-Path $env:windir 'Microsoft.NET\Framework64\v4.0.30319\csc.exe') /nologo /target:winexe "/out:$Path" $source
    if ($LASTEXITCODE -ne 0) { throw 'Failed to compile a fixture.' }
    return $Path
}

function Invoke-InstallTest([string] $Action, [switch] $ExpectFailure, [switch] $Discover, [switch] $Previous) {
    $failed = $false
    $message = ''
    try {
        if ($Action -eq 'repair') {
            & $repair -GameRoot $game
        }
        elseif ($ReleaseRoot) {
            $arguments = if ($Discover) { @('--steam-root', $steam, '--non-interactive') } else { @('--game-root', $game) }
            if ($Action -in 'install','sidecar') {
                $release = if ($Previous) { $UpgradeFrom } else { $package }
                $executable = Join-Path $release 'SpiritSyncInstaller.exe'
                if ($Action -eq 'sidecar') { $arguments += '--no-exe-replace' }
            }
            else {
                $executable = Join-Path $package 'SpiritSyncUninstaller.exe'
                if ($Action -eq 'keep') { $arguments += '--keep-files' }
            }
            # Capture negative cases without flooding logs with expected PowerShell stack traces.
            $ErrorActionPreference = 'Continue'
            $output = & $executable @arguments 2>&1
            $failed = $LASTEXITCODE -ne 0
            $message = $output -join [Environment]::NewLine
        }
        elseif ($Action -in 'install','sidecar') {
            $location = if ($Discover) { @{ SteamRoot = $steam } } else { @{ GameRoot = $game } }
            & (Join-Path $scripts 'install-spirit-sync-launcher.ps1') @location -BridgeSource $package -NoExeReplace:($Action -eq 'sidecar')
        }
        else {
            $location = if ($Discover) { @{ SteamRoot = $steam } } else { @{ GameRoot = $game } }
            & (Join-Path $scripts 'uninstall-spirit-sync-launcher.ps1') @location -RemoveSpiritSyncFiles:($Action -eq 'remove')
        }
    }
    catch {
        $failed = $true
        $message = $_.Exception.Message + [Environment]::NewLine + $_.ScriptStackTrace
    }
    if ($failed -ne [bool]$ExpectFailure) { throw "Unexpected $Action result. $message" }
    if ($Action -eq 'sidecar' -and $ReleaseRoot) {
        Assert-InstallTest ($message.Contains('"' + $wrapper + '" --spirit-sync-steam %command%')) 'Steam launch option contains a quoted path'
    }
}

Assert-SpiritSyncChild $repo $artifacts
Assert-SpiritSyncChild $artifacts $fixture
if (Test-Path -LiteralPath $fixture) { throw 'Fixture path already exists.' }
[IO.Directory]::CreateDirectory($game) | Out-Null
try {
    $a = New-InstallBinary (Join-Path $fixture 'a\BootstrapPackagedGame-Win64-Shipping.exe') 'BootstrapPackagedGame' 1
    $b = New-InstallBinary (Join-Path $fixture 'b\BootstrapPackagedGame-Win64-Shipping.exe') 'BootstrapPackagedGame' 2
    $c = New-InstallBinary (Join-Path $fixture 'c\BootstrapPackagedGame-Win64-Shipping.exe') 'BootstrapPackagedGame' 3
    [IO.File]::Copy($a, $rootExe)
    $shipping = Join-Path $game 'SpiritCity\Binaries\Win64\SpiritCity-Win64-Shipping.exe'
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($shipping)) | Out-Null
    [IO.File]::Copy($a, $shipping)

    $libraryList = Join-Path $steam 'steamapps\libraryfolders.vdf'
    $app = Join-Path $library 'steamapps\appmanifest_2113850.acf'
    Write-InstallFixture $app '"installdir" "Spirit City Lofi Sessions"'
    Write-InstallFixture $libraryList ('"path" "' + $library.Replace('\','\\') + '"')
    Assert-InstallTest ((Get-SpiritSyncGameRoot '' $steam) -eq $game) 'Steam library discovery finds a non-default game folder'
    $otherLibrary = Join-Path $steam 'steamapps\common'
    Write-InstallFixture (Join-Path $otherLibrary 'Spirit City Lofi Sessions\SpiritCity\Binaries\Win64\SpiritCity-Win64-Shipping.exe') 'second fixture'
    $ambiguous = $false
    try { $null = Get-SpiritSyncGameRoot '' $steam } catch { $ambiguous = $_.Exception.Message -match 'More than one' }
    Assert-InstallTest $ambiguous 'Ambiguous Steam installs require explicit selection'
    Remove-SpiritSyncWorkFolder $steam $otherLibrary
    if ($UpgradeFrom -and -not $ReleaseRoot) { throw 'Use -UpgradeFrom together with -ReleaseRoot.' }
    if ($ReleaseRoot) {
        $package = (Resolve-Path -LiteralPath $ReleaseRoot).Path
        if ($UpgradeFrom) { $UpgradeFrom = (Resolve-Path -LiteralPath $UpgradeFrom).Path }
        foreach ($root in @($package, $UpgradeFrom)) {
            if (-not $root) { continue }
            # The first public installer predates --game-root. Never invoke a
            # legacy executable whose default points at a real Steam install.
            if (-not [IO.File]::Exists((Join-Path $root 'scripts\spirit-sync-install-common.ps1'))) {
                throw 'Use legacy-upgrade.test.ps1 for releases before 0.2.0.'
            }
            foreach ($privateFile in '.env','spirit-sync.env','.spotify-tokens.json','.spirit-sync-native-export.json') {
                if (Test-Path -LiteralPath (Join-Path $root $privateFile)) { throw 'Use a clean package without credentials or preferences.' }
            }
            foreach ($name in 'SpiritSyncInstaller.exe','SpiritSyncUninstaller.exe','bin\SpiritCity.exe','bin\SpiritCityRuntimePatch.exe') {
                if (-not [IO.File]::Exists((Join-Path $root $name))) { throw "Missing $name." }
            }
        }
        foreach ($tool in 'SpiritSyncInstaller.exe','SpiritSyncUninstaller.exe') {
            $ErrorActionPreference = 'Continue'
            $notice = & (Join-Path $package $tool) --non-interactive --steam-root (Join-Path $fixture 'Missing') 2>&1
            $code = $LASTEXITCODE
            $ErrorActionPreference = 'Stop'
            Assert-InstallTest ($code -eq 2 -and ($notice -join ' ') -match 'Browse local files') "$tool reports missing game and exits without input"
        }
    }
    else {
        $package = Join-Path $fixture 'fake release'
        [IO.Directory]::CreateDirectory((Join-Path $package 'bin')) | Out-Null
        foreach ($name in 'SpiritCity','SpiritCityRuntimePatch') {
            $file = New-InstallBinary (Join-Path $fixture "$name.dll") $name 1
            [IO.File]::Copy($file, (Join-Path $package "bin\$name.exe"))
        }
        Write-InstallFixture (Join-Path $package 'package.json') '{"name":"spirit-sync-spotify-integration"}'
        Write-InstallFixture (Join-Path $package 'package-lock.json') '{"packages":{"node_modules/express":{}}}'
        Write-InstallFixture (Join-Path $package 'node_modules\express\package.json') '{}'
        Write-InstallFixture (Join-Path $package 'node_modules\express\index.js') '// fixture'
        Write-InstallFixture (Join-Path $package 'dist\server.js') '// fixture'
        Write-InstallFixture (Join-Path $package 'public\ingame.html') 'new UI'
        Write-InstallFixture (Join-Path $package 'public\index.html') 'new UI'
        Write-InstallFixture (Join-Path $package 'public\player.js') '// fixture'
        Write-InstallFixture (Join-Path $package '.env') "PORT=47801$([Environment]::NewLine)TOKEN_STORE_PATH=ignore"
        Write-InstallFixture (Join-Path $package '.spotify-tokens.json') '{"fixture":"unrelated source login"}'
        Write-InstallFixture (Join-Path $package '.spirit-sync-native-export.json') '{"fixture":"unrelated source pins"}'
        [IO.Directory]::CreateDirectory((Join-Path $package 'scripts')) | Out-Null
        foreach ($name in 'repair-spirit-sync-launcher.ps1','spirit-sync-install-common.ps1') {
            [IO.File]::Copy((Join-Path $scripts $name), (Join-Path $package "scripts\$name"))
        }
        $badRuntime = Join-Path $package 'bin\node.exe'
        $badLicense = Join-Path $package 'bin\NODE-LICENSE.txt'
        Write-InstallFixture $badRuntime 'wrong runtime'
        Write-InstallFixture $badLicense 'wrong license'
        Invoke-InstallTest 'install' -ExpectFailure
        Assert-InstallTest (-not [IO.Directory]::Exists($install) -and -not [IO.File]::Exists($first)) 'Invalid bundled runtime is refused before any game files change'
        [IO.File]::Delete($badRuntime)
        [IO.File]::Delete($badLicense)
        [IO.File]::WriteAllLines((Join-Path $package 'bin\runtime-files.txt'), [string[]]@(Get-SpiritSyncPackageIndex $package))
        $page = Join-Path $package 'public\index.html'
        Write-InstallFixture $page 'broken extraction'
        Invoke-InstallTest 'install' -ExpectFailure
        Assert-InstallTest (-not [IO.Directory]::Exists($install)) 'Partial ZIP extraction cannot replace a working game'
        Write-InstallFixture $page 'new UI'
        $lockFile = Join-Path $game '.spirit-sync.install.lock'
        $lock = [IO.File]::Open($lockFile, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
        try {
            Invoke-InstallTest 'install' -ExpectFailure
            Assert-InstallTest (-not [IO.Directory]::Exists($install)) 'Concurrent installs cannot modify the same game'
        }
        finally { $lock.Dispose(); [IO.File]::Delete($lockFile) }
        $handle = [IO.File]::OpenRead($rootExe)
        try { Invoke-InstallTest 'install' -ExpectFailure }
        finally { $handle.Dispose() }
        Assert-InstallTest ((Test-SpiritSyncSameFile $rootExe $a) -and -not [IO.Directory]::Exists($install) -and
            -not [IO.File]::Exists($envPath)) 'Failed first installation rolls back its settings and empty app directory'
    }

    $process = Start-Process -FilePath $rootExe -WorkingDirectory $game -WindowStyle Hidden -PassThru
    try {
        Invoke-InstallTest 'install' -ExpectFailure
        Assert-InstallTest (-not (Test-Path -LiteralPath $install)) 'Running game blocks replacement'
    }
    finally { if (-not $process.HasExited) { $process.Kill(); $process.WaitForExit() } }

    $bundled = [IO.File]::Exists((Join-Path $package 'bin\node.exe'))
    $savedPath = $env:PATH
    try {
        $env:PATH = "$env:SystemRoot\System32;$env:SystemRoot"
        Invoke-InstallTest 'install' -ExpectFailure:(-not $bundled) -Previous:($bundled -and [bool]$UpgradeFrom)
        if (-not $bundled) {
            Assert-InstallTest (-not (Test-Path -LiteralPath $install)) 'Unbundled install requires Node.js and fails before changing the game'
        }
    }
    finally { $env:PATH = $savedPath }
    if ($bundled) {
        foreach ($name in $spiritSyncNodeHashes.Keys) {
            Assert-SpiritSyncNodeFile (Join-Path $install $name) $spiritSyncNodeHashes[$name]
        }
        Test-InstalledBridge (Join-Path $install 'node.exe')
    }
    else {
        Invoke-InstallTest 'install' -Previous:([bool]$UpgradeFrom)
        if ($ReleaseRoot) { Test-InstalledBridge (Get-Command node.exe).Source }
    }
    Assert-InstallTest ((Test-SpiritSyncSameFile $first $a) -and (Test-SpiritSyncSameFile $rootExe $wrapper)) 'Fresh install preserves stock'
    if (-not $ReleaseRoot) {
        Assert-InstallTest ([IO.File]::ReadAllText($envPath).Trim() -eq 'PORT=47801') 'Only approved .env settings are seeded'
        Assert-InstallTest (-not [IO.File]::Exists($login) -and -not [IO.File]::Exists($choice)) 'Fresh installs never import sign-in or pins from the source directory'
        [IO.File]::Delete($rootExe)
        Invoke-InstallTest 'repair'
        Assert-InstallTest (Test-SpiritSyncSameFile $wrapper $rootExe) 'Repair restores a missing root launcher'
        [IO.File]::Delete((Join-Path $install 'dist\server.js'))
        Invoke-InstallTest 'repair' -ExpectFailure
        [IO.File]::Delete($wrapper)
        [IO.File]::Delete((Join-Path $install 'package.json'))
        Invoke-InstallTest 'install'
        Assert-InstallTest ((Test-SpiritSyncSameFile $wrapper $rootExe) -and
            [IO.File]::Exists((Join-Path $install 'dist\server.js')) -and [IO.File]::Exists((Join-Path $install 'package.json'))) 'Reinstall recovers missing program files from a verified inventory'
        Invoke-InstallTest 'keep'
        [IO.File]::Delete((Join-Path $install 'public\player.js'))
        Invoke-InstallTest 'repair' -ExpectFailure
        Assert-InstallTest (Test-SpiritSyncSameFile $rootExe $a) 'Repair never activates a partial installation missing a tracked player file'
        $dependency = Join-Path $install 'node_modules\express\index.js'
        $timestamp = [IO.File]::GetLastWriteTimeUtc($dependency)
        & (Join-Path $scripts 'install-spirit-sync-launcher.ps1') -GameRoot $game -BridgeSource $package -SkipNodeModules -NoExeReplace
        Assert-InstallTest ([IO.File]::GetLastWriteTimeUtc($dependency) -eq $timestamp -and
            [IO.File]::Exists((Join-Path $install 'public\player.js'))) 'A complete dependency tree can be reused while reinstalling a damaged player'
        [IO.File]::Delete($dependency)
        $blocked = $false
        try { & (Join-Path $scripts 'install-spirit-sync-launcher.ps1') -GameRoot $game -BridgeSource $package -SkipNodeModules }
        catch { $blocked = $_.Exception.Message -like '*-SkipNodeModules*' }
        Assert-InstallTest ($blocked -and (Test-SpiritSyncSameFile $rootExe $a)) 'Partial dependencies cannot become a new install baseline'
        Invoke-InstallTest 'install'
        $old = New-InstallBinary (Join-Path $fixture 'old\SpiritCity.dll') 'SpiritCity' 0
        [IO.File]::Copy($old, $wrapper, $true)
        Invoke-InstallTest 'repair' -ExpectFailure
        Invoke-InstallTest 'install'
        Assert-InstallTest ((Test-SpiritSyncSameFile $wrapper $rootExe) -and -not (Test-SpiritSyncSameFile $wrapper $old)) 'Reinstall replaces a stale sidecar only when the installed root is recognized'
        Assert-InstallTest (-not [IO.File]::Exists($login) -and -not [IO.File]::Exists($choice)) 'Reinstall never restores a signed-out account or cleared pins'
    }
    Write-InstallFixture $envPath 'PORT=47230'
    Write-InstallFixture $login '{"fixture":true}'
    Write-InstallFixture $choice '{"source":"spotify:liked"}'
    Write-ProxyFixture $cache -Legacy:(-not $ReleaseRoot)
    Write-InstallFixture $installedPage 'previous UI'
    Write-InstallFixture (Join-Path $install 'spirit-sync.log') 'test session'

    if (-not $ReleaseRoot) {
        # Simulate an original installation before inventory files and the repair command.
        # Replace both launchers with a different version, then let Steam overwrite the root.
        [IO.File]::Copy($old, $wrapper, $true)
        [IO.File]::Copy($old, $rootExe, $true)
        [IO.File]::Delete((Join-Path $install '.installed-files.json'))
        Remove-SpiritSyncWorkFolder $install (Join-Path $install 'scripts')
        Write-InstallFixture (Join-Path $install 'public\export.js') 'obsolete code'
        $extra = Join-Path $install 'node_modules\personal.txt'
        Write-InstallFixture $extra 'unrelated file'
        Invoke-InstallTest 'remove' -ExpectFailure
        Assert-InstallTest ([IO.File]::ReadAllText($extra) -eq 'unrelated file') 'Legacy dependency cleanup refuses unrelated files'
        [IO.File]::Delete($extra)
        $bridge = Join-Path $install 'dist\server.js'
        Write-InstallFixture $bridge 'setTimeout(() => {}, 30000);'
        $process = Start-Process -FilePath (Get-Command node.exe).Source -ArgumentList ('"' + $bridge + '"') -WorkingDirectory $install -WindowStyle Hidden -PassThru
        try {
            Invoke-InstallTest 'install' -ExpectFailure
            Assert-InstallTest ((Test-SpiritSyncSameFile $rootExe $old) -and -not $process.HasExited) 'Running bridge blocks replacement only for its installation'
        }
        finally { if (-not $process.HasExited) { $process.Kill(); $process.WaitForExit() } }
    }

    [IO.File]::Copy($b, $rootExe, $true)
    $handle = [IO.File]::Open($rootExe, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    try { Invoke-InstallTest 'install' -ExpectFailure }
    finally { $handle.Dispose() }
    Assert-InstallTest ((Test-SpiritSyncSameFile $rootExe $b) -and [IO.File]::ReadAllText($installedPage) -eq 'previous UI') 'Locked launcher rolls back all app swaps'

    Invoke-InstallTest 'install' -Discover
    Assert-InstallTest ((Test-SpiritSyncSameFile $first $a) -and (Test-SpiritSyncSameFile $latest $b)) 'Steam update backup and original coexist'
    if (-not $ReleaseRoot) {
        $aborted = $false
        try {
            Invoke-SpiritSyncChange $game {
                param($work)
                $plan = Get-SpiritSyncLauncherPlan $game -Restore
                [IO.File]::Copy($c, $latest, $true)
                Set-SpiritSyncLauncher $plan $work
            }
        }
        catch { $aborted = $_.Exception.Message -like '*launcher source changed*' }
        Assert-InstallTest ($aborted -and (Test-SpiritSyncSameFile $rootExe $wrapper) -and
            (Test-SpiritSyncSameFile $latest $c)) 'A Steam backup changed since preflight cannot replace the game launcher'
        [IO.File]::Copy($b, $latest, $true)
    }
    if ($UpgradeFrom) {
        Assert-InstallTest ((Test-SpiritSyncSameFile $wrapper (Join-Path $package 'bin\SpiritCity.exe')) -and
            (Test-SpiritSyncSameFile (Join-Path $install 'SpiritCityRuntimePatch.exe') (Join-Path $package 'bin\SpiritCityRuntimePatch.exe')) -and
            (Test-SpiritSyncSameFile $installedPage (Join-Path $package 'public\ingame.html')) -and
            (Test-SpiritSyncSameFile (Join-Path $install 'package.json') (Join-Path $package 'package.json')) -and
            ([IO.File]::Exists((Join-Path $install 'node.exe')) -eq $bundled)) 'Upgrade uses the current launcher, patcher, runtime and player'
        $node = if ($bundled) { Join-Path $install 'node.exe' } else { (Get-Command node.exe).Source }
        Test-InstalledBridge $node
    }
    if (-not $ReleaseRoot) {
        Assert-InstallTest ((Test-SpiritSyncSameFile $rootExe $wrapper) -and -not (Test-SpiritSyncSameFile $wrapper $old) -and
            -not [IO.File]::Exists((Join-Path $install 'public\export.js'))) 'Upgrade replaces legacy wrapper and drops obsolete program files'
    }
    Assert-InstallTest ([IO.File]::ReadAllText($envPath) -eq 'PORT=47230' -and [IO.File]::ReadAllText($login) -eq '{"fixture":true}' -and
        [IO.File]::ReadAllText($choice) -eq '{"source":"spotify:liked"}' -and [IO.File]::Exists((Join-Path $cache 'song.wav'))) 'Upgrade preserves settings, account and cached library'
    Invoke-InstallTest 'keep'
    Assert-InstallTest ((Test-SpiritSyncSameFile $rootExe $b) -and [IO.File]::Exists($login)) 'Keep-files restores current Steam build'
    $stamp = [IO.File]::GetLastWriteTimeUtc($latest)
    if ($ReleaseRoot) { Invoke-InstallTest 'repair' }
    else {
        # Only the synthetic fixture executable is started. Never start a real game launcher.
        $process = Start-Process -FilePath $wrapper -WorkingDirectory $install -WindowStyle Hidden -PassThru
        try {
            Invoke-InstallTest 'repair'
            Assert-InstallTest (-not $process.HasExited) 'The running installed wrapper can repair the root launcher'
        }
        finally { if (-not $process.HasExited) { $process.Kill(); $process.WaitForExit() } }
    }
    Invoke-InstallTest 'repair'
    Assert-InstallTest ((Test-SpiritSyncSameFile $rootExe $wrapper) -and [IO.File]::GetLastWriteTimeUtc($latest) -eq $stamp) 'Repeated repair is idempotent'

    [IO.File]::Copy($c, $rootExe, $true)
    Invoke-InstallTest 'keep'
    Assert-InstallTest (Test-SpiritSyncSameFile $rootExe $c) 'Steam-updated root is never downgraded on uninstall'
    Invoke-InstallTest 'repair'
    Assert-InstallTest ((Test-SpiritSyncSameFile $latest $c) -and (Test-SpiritSyncSameFile $first $a)) 'Repair preserves another Steam update'
    Invoke-InstallTest 'sidecar'
    Assert-InstallTest ((Test-SpiritSyncSameFile $rootExe $c) -and [IO.File]::Exists($wrapper)) 'Sidecar install restores stock and keeps installed launcher'
    $record = Get-Content -LiteralPath (Join-Path $install '.installed-files.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    Assert-InstallTest ($record.sidecar -is [bool] -and $record.sidecar) 'An upgrade can detect the selected sidecar mode'

    Write-InstallFixture $rootExe 'unrelated launcher'
    Invoke-InstallTest 'install' -ExpectFailure
    Assert-InstallTest ([IO.File]::ReadAllText($rootExe) -eq 'unrelated launcher') 'Unrecognized root launcher is left intact'
    [IO.File]::Copy($c, $rootExe, $true)

    $other = Join-Path $fixture 'unrelated'
    $link = Join-Path $install 'public\junction'
    Write-InstallFixture (Join-Path $other 'keep.txt') 'keep'
    New-Item -ItemType Junction -Path $link -Target $other | Out-Null
    try {
        Invoke-InstallTest 'remove' -ExpectFailure
        Assert-InstallTest ([IO.File]::Exists((Join-Path $other 'keep.txt'))) 'Junction blocks cleanup without touching its target'
    }
    finally { [IO.Directory]::Delete($link) }

    if (-not $ReleaseRoot) {
        $handle = [IO.File]::OpenRead($login)
        try { Invoke-InstallTest 'remove' -ExpectFailure }
        finally { $handle.Dispose() }
        Assert-InstallTest ([IO.File]::Exists($wrapper) -and [IO.File]::Exists($choice) -and
            [IO.File]::Exists($envPath) -and [IO.File]::Exists($login)) 'Locked sign-in file rolls back an interrupted uninstall'
        $custom = Join-Path $install 'public\personal.txt'
        Write-InstallFixture $custom 'personal material'
        Invoke-InstallTest 'remove' -ExpectFailure
        Assert-InstallTest ([IO.File]::ReadAllText($custom) -eq 'personal material' -and [IO.File]::Exists($wrapper)) 'Additional files block deletion of managed program folders'
        [IO.File]::Delete($custom)
        $lookalike = Join-Path $install ('public\in' + [char]0x200B + 'game.html')
        Write-InstallFixture $lookalike 'personal material'
        Invoke-InstallTest 'remove' -ExpectFailure
        Assert-InstallTest ([IO.File]::ReadAllText($lookalike) -eq 'personal material') 'Invisible characters cannot disguise an extra file as managed code'
        [IO.File]::Delete($lookalike)
        $runtime = Join-Path $install 'node.exe'
        Write-InstallFixture $runtime 'personal runtime'
        Invoke-InstallTest 'remove' -ExpectFailure
        Assert-InstallTest ([IO.File]::ReadAllText($runtime) -eq 'personal runtime') 'Unmanaged Node.js runtime is preserved'
        [IO.File]::Delete($runtime)
    }

    $note = Join-Path $install 'personal.txt'
    Write-InstallFixture $note 'keep this'
    Invoke-InstallTest 'remove' -Discover
    Assert-InstallTest ((Test-SpiritSyncSameFile $rootExe $c) -and (Test-SpiritSyncSameFile $first $a) -and
        -not [IO.File]::Exists($login) -and -not [IO.File]::Exists($choice) -and ([IO.File]::Exists($envPath) -eq (-not $ReleaseRoot)) -and
        -not [IO.File]::Exists((Join-Path $install 'spirit-sync.log')) -and
        -not [IO.File]::Exists($wrapper) -and -not [IO.Directory]::Exists($cache) -and [IO.File]::Exists($note)) 'Full uninstall removes owned files and keeps unrelated user files'
    [IO.File]::Delete($note)
    if (-not $ReleaseRoot) { Write-InstallFixture $envPath 'PORT=47415' }
    Invoke-InstallTest 'install'
    $record = Get-Content -LiteralPath (Join-Path $install '.installed-files.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    Assert-InstallTest ($record.sidecar -is [bool] -and -not $record.sidecar) 'Direct installation records the selected launcher mode'
    if (-not $ReleaseRoot) {
        $audioRoot = Join-Path $install 'CustomAudio'
        New-Item -ItemType Junction -Path $audioRoot -Target $other | Out-Null
        try {
            Invoke-InstallTest 'keep'
            Invoke-InstallTest 'repair' -ExpectFailure
            Invoke-InstallTest 'install' -ExpectFailure
            Assert-InstallTest ((Test-SpiritSyncSameFile $rootExe $c) -and [IO.File]::ReadAllText((Join-Path $other 'keep.txt')) -eq 'keep') 'Install and repair cannot redirect generated music through a junction'
        }
        finally { [IO.Directory]::Delete($audioRoot) }
        Invoke-InstallTest 'repair'
    }
    if ($LargeLibrary) { Test-LargeLibraryRemoval }
    else { Invoke-InstallTest 'remove' }
    Assert-InstallTest ((Test-SpiritSyncSameFile $rootExe $c) -and -not [IO.Directory]::Exists($install)) 'Clean reinstall and full uninstall restore stock'
    if (-not $ReleaseRoot) {
        Assert-InstallTest ([IO.File]::ReadAllText($envPath) -eq 'PORT=47415') 'Full uninstall preserves pre-existing user settings'

        $clean = Join-Path $fixture 'Second Steam Game'
        $cleanExe = Join-Path $clean 'SpiritCity.exe'
        Write-InstallFixture (Join-Path $clean 'SpiritCity\Binaries\Win64\SpiritCity-Win64-Shipping.exe') 'fixture'
        [IO.File]::Copy($a, $cleanExe)
        & (Join-Path $scripts 'install-spirit-sync-launcher.ps1') -GameRoot $clean -BridgeSource $package -NoExeReplace
        Assert-InstallTest ((Test-SpiritSyncSameFile $cleanExe $a) -and -not [IO.File]::Exists((Join-Path $clean 'SpiritCityBackup.exe'))) 'Fresh sidecar install leaves Steam launcher and backup paths alone'
        $manual = Join-Path $clean 'SpiritSync\CustomAudio\Spotify\Music\personal.wav'
        Write-InstallFixture $manual 'personal recording'
        & (Join-Path $scripts 'install-spirit-sync-launcher.ps1') -GameRoot $clean -BridgeSource $package
        Assert-InstallTest ((Test-SpiritSyncSameFile $cleanExe (Join-Path $clean 'SpiritSync\SpiritCity.exe')) -and
            (Test-SpiritSyncSameFile $a (Join-Path $clean 'SpiritCityBackup.exe'))) 'Switching from sidecar to direct preserves the original launcher'
        & (Join-Path $scripts 'install-spirit-sync-launcher.ps1') -GameRoot $clean -BridgeSource $package -NoExeReplace
        Assert-InstallTest ((Test-SpiritSyncSameFile $cleanExe $a) -and [IO.File]::Exists($manual)) 'Switching back to sidecar restores the original launcher'
        & (Join-Path $scripts 'uninstall-spirit-sync-launcher.ps1') -GameRoot $clean -RemoveSpiritSyncFiles
        Assert-InstallTest ([IO.File]::ReadAllText($manual) -eq 'personal recording' -and (Test-SpiritSyncSameFile $cleanExe $a)) 'Unrecognized audio is retained during full uninstall'
        & (Join-Path $scripts 'install-spirit-sync-launcher.ps1') -GameRoot $clean -BridgeSource $package
        & (Join-Path $scripts 'uninstall-spirit-sync-launcher.ps1') -GameRoot $clean -RemoveSpiritSyncFiles
        Assert-InstallTest ([IO.File]::ReadAllText($manual) -eq 'personal recording' -and (Test-SpiritSyncSameFile $cleanExe $a)) 'Reinstall and second removal preserve a personal Custom recording'
        foreach ($case in 'verified','ordered','unlisted-key','journal','arriving-photo','arriving-code','art-edited','art-oversize','recording','extra-photo','empty-folder','link') {
            Test-AudioProtection $case
        }
    }
    Write-Host "$script:checks installer checks passed."
}
finally {
    Remove-SpiritSyncWorkFolder $artifacts $fixture
}
