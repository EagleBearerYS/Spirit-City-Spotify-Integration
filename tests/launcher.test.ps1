# Run after npm run build on Windows. By default publish the current launcher into
# the fixture. -Launcher accepts a published single-file EXE, -ReleaseRoot a clean package.
param([string] $ReleaseRoot, [string] $Launcher)

$ErrorActionPreference = 'Stop'
if ($ReleaseRoot -and $Launcher) { throw 'Choose either -Launcher or -ReleaseRoot.' }
$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
. (Join-Path $repo 'scripts\spirit-sync-install-common.ps1')
. (Join-Path $repo 'scripts\build-spirit-sync-runtime.ps1')
Assert-SpiritSyncSystemNode
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$source = $repo
if ($ReleaseRoot) {
    $source = (Resolve-Path -LiteralPath $ReleaseRoot).Path
    $Launcher = Join-Path $source 'bin\SpiritCity.exe'
}
Assert-SpiritSyncPackage $source
foreach ($file in 'dist\server.js','public\ingame.html') {
    if (-not [IO.File]::Exists((Join-Path $source $file))) { throw "Missing $file. Build the bridge first." }
}
if (-not [IO.File]::Exists((Join-Path $repo 'node_modules\express\package.json'))) {
    throw 'Install the repository dependencies first.'
}

$artifacts = Join-Path $repo 'artifacts'
$fixture = Join-Path $artifacts ('launcher-test-' + [IO.Path]::GetRandomFileName())
$game = Join-Path $fixture 'Test Steam Game'
$bridge = Join-Path $game 'SpiritSync'
$rootExe = Join-Path $game 'SpiritCity.exe'
$sidecar = Join-Path $bridge 'SpiritCity.exe'
$fallback = Join-Path $game 'SpiritCitySteamBackup.exe'
$privatePath = Join-Path $fixture 'tools'
$profileDir = Join-Path $fixture 'profile'
$serverExe = Join-Path $privatePath 'node.exe'
$script:checks = 0

function Assert-LauncherTest([bool] $Condition, [string] $Description) {
    if (-not $Condition) { throw "FAILED: $Description" }
    $script:checks++
    Write-Host "PASS $Description"
}

function Start-FixtureProcess([string] $File, [string] $Directory, [string[]] $Arguments, [int] $Port = 0) {
    Assert-SpiritSyncChild $fixture $File
    Assert-SpiritSyncChild $fixture $Directory
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $File
    $info.WorkingDirectory = $Directory
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.WindowStyle = 'Hidden'
    # Use the same controlled arguments on Windows PowerShell 5.1 and PowerShell 7.
    $info.Arguments = ($Arguments | ForEach-Object { '"' + $_ + '"' }) -join ' '
    $variables = $info.EnvironmentVariables
    $variables.Clear()
    $variables['SystemRoot'] = $env:SystemRoot
    $variables['WINDIR'] = $env:SystemRoot
    $variables['PATH'] = "$privatePath;$env:SystemRoot\System32;$env:SystemRoot"
    foreach ($name in 'USERPROFILE','HOME','LOCALAPPDATA','APPDATA','TEMP','TMP','DOTNET_BUNDLE_EXTRACT_BASE_DIR') {
        $variables[$name] = $profileDir
    }
    if ($Port) { $variables['PORT'] = [string]$Port }
    return [Diagnostics.Process]::Start($info)
}

function Test-LauncherPort([int] $Port) {
    $listeners = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
    return $listeners.Port -contains $Port
}

function Read-LauncherJournal([string] $Path) {
    $stream = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
    try {
        $reader = [IO.StreamReader]::new($stream)
        try { return $reader.ReadToEnd() }
        finally { $reader.Dispose() }
    }
    finally { $stream.Dispose() }
}

function Get-FixtureChild([int] $ChildId, [string] $ExpectedPath) {
    Assert-SpiritSyncChild $fixture $ExpectedPath
    $child = [Diagnostics.Process]::GetProcessById($ChildId)
    if ($child.MainModule.FileName -ne $ExpectedPath) { throw 'Unexpected child process identity.' }
    return $child
}

function Stop-FixtureProcess([Diagnostics.Process] $Process) {
    if ($null -eq $Process) { return }
    try {
        if (-not $Process.HasExited) {
            Assert-SpiritSyncChild $fixture $Process.MainModule.FileName
            $Process.Kill()
            if (-not $Process.WaitForExit(5000)) { throw 'A fixture process did not stop.' }
        }
    }
    finally { $Process.Dispose() }
}

function Invoke-LauncherCase([string] $Case) {
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    try {
        $listener.Start()
        $port = $listener.LocalEndpoint.Port
    }
    finally { $listener.Stop() }
    $owner = $player = $server = $report = $null
    $marker = Join-Path $game "$Case.json"
    $release = Join-Path $game "$Case.exit"
    $exe = $rootExe
    $gameDir = $game
    $serviceDir = $bridge
    $options = @('--spirit-sync-no-runtime-patch','--spirit-sync-no-cef-watch','--spirit-sync-skip-auth-wait')
    $forwarded = @($Case, '-windowed', '-ExecCmds=stat fps', 'slot with spaces', '', "Moon $([char]0x661F)", '-ResX=1280')
    if ($Case -eq 'steam') {
        $exe = $sidecar
        $options += @('--spirit-sync-steam', $rootExe)
    }
    if ($Case -eq 'missing-bridge') {
        $serviceDir = Join-Path $fixture 'Missing Bridge'
        [IO.Directory]::CreateDirectory($serviceDir) | Out-Null
        $options += "--spirit-sync-bridge-root=$serviceDir"
    }
    if ($Case -eq 'missing-game') {
        $gameDir = Join-Path $fixture 'Missing Game'
        [IO.Directory]::CreateDirectory($gameDir) | Out-Null
        $options += @("--spirit-sync-game-root=$gameDir", "--spirit-sync-bridge-root=$bridge")
    }
    $journal = Join-Path $serviceDir 'spirit-sync.log'
    [IO.File]::WriteAllText((Join-Path $gameDir 'spirit-sync.env'), "PORT=$port")
    try {
        if ($Case -eq 'reuse') {
            $server = Start-FixtureProcess $serverExe $bridge @('dist\server.js') $port
            $clock = [Diagnostics.Stopwatch]::StartNew()
            while (-not (Test-LauncherPort $port) -and -not $server.HasExited -and $clock.ElapsedMilliseconds -lt 8000) {
                Start-Sleep -Milliseconds 50
            }
            Assert-LauncherTest (Test-LauncherPort $port) 'Standalone test bridge is listening'
        }
        $owner = Start-FixtureProcess $exe $game ($options + 'probe.cjs' + $forwarded)
        if ($Case -eq 'missing-game') {
            Assert-LauncherTest ($owner.WaitForExit(12000) -and $owner.ExitCode -eq 1) 'Missing game returns failure'
            $log = Read-LauncherJournal $journal
            Assert-LauncherTest ($log.Contains('Bridge started') -and -not $log.Contains('Setup unavailable') -and
                $log.Contains('Could not run Spirit City') -and
                -not (Test-LauncherPort $port)) 'Game start failure releases the owned bridge'
            return
        }

        $clock = [Diagnostics.Stopwatch]::StartNew()
        while (-not [IO.File]::Exists($marker) -and -not $owner.HasExited -and $clock.ElapsedMilliseconds -lt 12000) {
            Start-Sleep -Milliseconds 30
        }
        Assert-LauncherTest ([IO.File]::Exists($marker) -and -not $owner.HasExited) "$Case waits for the game"
        $report = [IO.File]::ReadAllText($marker) | ConvertFrom-Json
        $player = Get-FixtureChild $report.child $fallback
        Assert-LauncherTest ($report.parent -eq $owner.Id -and $report.cwd -eq $game -and $report.clean -and
            ($report.arguments -join '|') -ceq ($forwarded -join '|')) "$Case preserves game arguments and the isolated working directory"
        $log = Read-LauncherJournal $journal
        if ($Case -eq 'missing-bridge') {
            Assert-LauncherTest (-not (Test-LauncherPort $port) -and $log.Contains('Setup unavailable')) 'Game still starts without the bridge'
        }
        elseif ($Case -in 'late','late-exit') {
            $started = [regex]::Match($log, 'Bridge started \(PID (\d+)\)')
            $server = Get-FixtureChild ([int]$started.Groups[1].Value) $serverExe
            $gate = Join-Path $serviceDir "$port.check"
            Assert-LauncherTest ($log.Contains('Retrying while the game loads') -and
                -not [IO.File]::Exists("$gate.session")) "$Case starts the game before the bridge is ready"
            [IO.File]::WriteAllText($gate, 'test')
            $clock.Restart()
            while (-not [IO.File]::Exists("$gate.seen") -and -not $server.HasExited -and $clock.ElapsedMilliseconds -lt 5000) {
                Start-Sleep -Milliseconds 30
            }
            Assert-LauncherTest ([IO.File]::Exists("$gate.seen") -and
                -not [IO.File]::Exists("$gate.session")) "$Case rejects a different PID during background health checks"
            if ($Case -eq 'late') {
                [IO.File]::WriteAllText("$gate.ready", 'test')
                $clock.Restart()
                while (-not [IO.File]::Exists("$gate.session") -and -not $server.HasExited -and $clock.ElapsedMilliseconds -lt 5000) {
                    Start-Sleep -Milliseconds 30
                }
                Assert-LauncherTest ([IO.File]::Exists("$gate.session") -and -not $player.HasExited) 'Late readiness starts the session alongside the game'
            }
        }
        else {
            Assert-LauncherTest ($report.ready -and $report.port -eq $port -and -not $log.Contains('Setup unavailable')) "$Case serves health and the real in-game page at game startup"
            if ($server) {
                Assert-LauncherTest ($server.Id -eq $report.server) 'A compatible standalone bridge is reused'
            }
            else { $server = Get-FixtureChild $report.server $serverExe }
        }
        if ($Case -eq 'forced') {
            # Kill only the wrapper. The bridge must detect that its owner vanished on its own.
            $owner.Kill()
            Assert-LauncherTest ($owner.WaitForExit(3000) -and $server.WaitForExit(7000) -and
                -not $player.HasExited -and -not (Test-LauncherPort $port)) 'Forced wrapper exit stops only the owned bridge'
        }
        $code = if ($Case -eq 'steam') { 23 } else { 0 }
        [IO.File]::WriteAllText("$release.tmp", [string]$code)
        [IO.File]::Move("$release.tmp", $release)
        Assert-LauncherTest ($player.WaitForExit(5000)) "$Case game process exits on request"
        Assert-LauncherTest ([IO.File]::ReadAllLines((Join-Path $game "$Case.starts")).Length -eq 1) "$Case launches exactly one game"
        if ($Case -ne 'forced') {
            Assert-LauncherTest ($owner.WaitForExit(7000) -and $owner.ExitCode -eq $code) "$Case forwards the game exit code"
        }
        if ($Case -eq 'reuse') {
            Assert-LauncherTest (-not $server.HasExited -and (Test-LauncherPort $port)) 'Game exit preserves a standalone bridge'
        }
        elseif ($server) {
            Assert-LauncherTest ($server.WaitForExit(3000) -and -not (Test-LauncherPort $port)) "$Case leaves no owned listener"
        }
        if ($Case -eq 'late') {
            Assert-LauncherTest ([IO.File]::ReadAllText("$gate.session") -eq 'ok') 'Only a verified late bridge starts exactly one session'
        }
        elseif ($Case -eq 'late-exit') {
            Assert-LauncherTest (-not [IO.File]::Exists("$gate.session")) 'Exiting during retry starts no session'
        }
    }
    catch {
        if ($report.error) { Write-Host "Probe error $($report.error)" }
        if ([IO.File]::Exists($journal)) { Write-Host (Read-LauncherJournal $journal) }
        if ([IO.File]::Exists("$release.result")) { Write-Host "Probe exit $([IO.File]::ReadAllText("$release.result"))" }
        throw
    }
    finally {
        # On an early assertion failure, release the bounded probe and allow normal cleanup.
        if (-not [IO.File]::Exists($release)) { [IO.File]::WriteAllText($release, '0') }
        if ($owner) { $null = $owner.WaitForExit(2500) }
        Stop-FixtureProcess $owner
        Stop-FixtureProcess $player
        Stop-FixtureProcess $server
        if ([IO.File]::Exists($journal)) {
            foreach ($entry in [regex]::Matches((Read-LauncherJournal $journal), '(Bridge|Game) started \(PID (\d+)\)')) {
                $path = if ($entry.Groups[1].Value -eq 'Game') { $fallback } else { $serverExe }
                try { $child = Get-FixtureChild ([int]$entry.Groups[2].Value) $path }
                catch [ArgumentException] { continue } # Already exited.
                Stop-FixtureProcess $child
            }
        }
    }
}

Assert-SpiritSyncChild $repo $artifacts
Assert-SpiritSyncChild $artifacts $fixture
if (Test-Path -LiteralPath $fixture) { throw 'Fixture path already exists.' }
[IO.Directory]::CreateDirectory($fixture) | Out-Null
try {
    foreach ($dir in $bridge, $profileDir, $privatePath) { [IO.Directory]::CreateDirectory($dir) | Out-Null }
    if (-not $Launcher) {
        $Launcher = Join-Path $fixture 'published\SpiritCity.exe'
        Publish-SpiritSyncBinary $repo $fixture 'SpiritSyncLauncher' $Launcher
    }
    $Launcher = (Resolve-Path -LiteralPath $Launcher).Path
    Assert-SpiritSyncBinary $Launcher 'SpiritCity.dll'
    [IO.File]::Copy($Launcher, $rootExe)
    [IO.File]::Copy($Launcher, $sidecar)
    [IO.File]::Copy($node, $fallback)
    $bundled = Join-Path $source 'bin\node.exe'
    if ($ReleaseRoot -and [IO.File]::Exists($bundled)) {
        Assert-SpiritSyncNodeFile $bundled $spiritSyncNodeHashes['node.exe']
        $serverExe = Join-Path $bridge 'node.exe'
        [IO.File]::Copy($bundled, $serverExe)
    }
    else { [IO.File]::Copy($node, $serverExe) }
    # Node resolves modules from the repo ancestor. Never copy an environment file,
    # token store, native writer or runtime patcher into this installation.
    [IO.File]::Copy((Join-Path $source 'package.json'), (Join-Path $bridge 'package.json'))
    foreach ($folder in 'dist','public') {
        $tree = Join-Path $source $folder
        foreach ($item in Get-SpiritSyncFiles $tree) {
            if ($item -notmatch '\.(js|css|html|svg|png|webp|ico|woff2?)$') { continue }
            $destination = Join-Path $bridge "$folder\$item"
            [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($destination)) | Out-Null
            [IO.File]::Copy((Join-Path $tree $item), $destination)
        }
    }
    [IO.File]::WriteAllText((Join-Path $game 'probe.cjs'), @'
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const args = process.argv.slice(2);
const name = args[0];
if (!['normal', 'steam', 'forced', 'reuse', 'missing-bridge', 'late', 'late-exit'].includes(name)) process.exit(90);
const base = path.join(__dirname, name);
process.on('exit', code => fs.writeFileSync(base + '.exit.result', String(code)));
fs.appendFileSync(base + '.starts', process.pid + '\n');
const port = Number(fs.readFileSync(path.join(__dirname, 'spirit-sync.env'), 'utf8').split('=')[1]);
const report = {
  parent: process.ppid, child: process.pid, cwd: process.cwd(), arguments: args, port,
  clean: !Object.keys(process.env).some(k => /^(SPOTIFY|SPIRIT_|TOKEN_STORE_PATH|CLIENT_?ID|CLIENT_?SECRET|NODE_)/i.test(k))
};
async function probe() {
  const get = route => new Promise((resolve, reject) => {
    const request = http.get({host: '127.0.0.1', port, path: route, agent: false}, response => {
      let body = '';
      response.setEncoding('utf8').on('data', chunk => body += chunk).on('error', reject);
      response.on('end', () => response.statusCode === 200 ? resolve(body) : reject(Error('route unavailable')));
    });
    request.setTimeout(2500, () => request.destroy(Error('timeout'))).on('error', reject);
  });
  const health = JSON.parse(await get('/api/health'));
  report.server = health.pid;
  const config = JSON.parse(await get('/api/config'));
  const page = await get('/spirit-sync');
  report.ready = health.service === 'spirit-sync' && health.protocol === 2 && health.native === false &&
    !config.hasClientId && !config.clientSecretProvided &&
    config.redirectUri === 'http://127.0.0.1:' + port + '/auth/callback' &&
    page === fs.readFileSync(path.join(__dirname, 'SpiritSync/public/ingame.html'), 'utf8');
}
(async () => {
  if (!['missing-bridge', 'late', 'late-exit'].includes(name)) {
    try { await probe(); } catch (error) { report.ready = false; report.error = error.code ?? error.name; }
  }
  fs.writeFileSync(base + '.tmp', JSON.stringify(report));
  fs.renameSync(base + '.tmp', base + '.json');
  const deadline = Date.now() + 20000;
  const wait = setInterval(() => {
    if (fs.existsSync(base + '.exit')) process.exitCode = Number(fs.readFileSync(base + '.exit', 'utf8'));
    else if (Date.now() > deadline) process.exitCode = 91;
    else return;
    clearInterval(wait);
  }, 25);
})();
'@)
    foreach ($scenario in 'normal','steam','missing-bridge','missing-game','reuse','forced') {
        Invoke-LauncherCase $scenario
    }
    # After testing the real service, replace only the temporary copy with a
    # gated responder. Health stays incompatible until the test game is running.
    [IO.File]::WriteAllText((Join-Path $bridge 'dist\server.js'), @'
import fs from 'node:fs';
import http from 'node:http';
const gate = process.env.PORT + '.check';
let verified = false;
http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (req.url === '/api/health') {
    verified = fs.existsSync(gate + '.ready');
    if (fs.existsSync(gate) && !verified) fs.writeFileSync(gate + '.seen', 'test');
    return res.end(JSON.stringify({service:'spirit-sync', protocol:2, native:false, pid:verified ? process.pid : process.pid + 1}));
  }
  if (req.url === '/api/session/start' && req.method === 'POST') {
    fs.appendFileSync(gate + '.session', verified ? 'ok' : 'unexpected');
    return res.end(JSON.stringify({hasClientId:false, authorizationReady:false}));
  }
  res.writeHead(404);
  res.end();
}).listen(Number(process.env.PORT), '127.0.0.1');
setTimeout(() => process.exit(92), 30000).unref();
'@)
    foreach ($scenario in 'late','late-exit') { Invoke-LauncherCase $scenario }
    Assert-LauncherTest (-not [IO.File]::Exists((Join-Path $bridge '.spotify-tokens.json')) -and
        -not [IO.Directory]::Exists((Join-Path $bridge 'CustomAudio'))) 'Offline tests never create tokens or native music'
    Write-Host "$script:checks launcher checks passed."
}
finally {
    Remove-SpiritSyncWorkFolder $artifacts $fixture
}
